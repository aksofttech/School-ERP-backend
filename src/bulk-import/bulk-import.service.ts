import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Gender, Role } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { RedisCacheService } from '../common/cache/redis-cache.service';
import { validateStudentDates } from '../common/utils/business-validation';
import {
  parseSpreadsheetUpload,
  normalizeDateCell,
} from './spreadsheet-parser';

export interface RowValidationError {
  field: string;
  message: string;
}

export interface BulkDryRunRowResult {
  rowNumber: number;
  status: 'valid' | 'error';
  data: Record<string, string>;
  errors: RowValidationError[];
  resolved?: {
    classId?: string;
    sectionId?: string;
  };
}

export interface BulkDryRunResponse {
  entity: 'students' | 'teachers';
  summary: {
    total: number;
    validCount: number;
    errorCount: number;
    headline: string;
    sampleErrors: string[];
  };
  rows: BulkDryRunRowResult[];
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizePhoneDigits(phone?: string): string {
  const raw = String(phone || '').trim();
  if (!raw) return '';
  let digits = raw.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }
  return digits;
}

function isValidPhoneValue(phone: string): boolean {
  const raw = phone.trim();
  if (!raw) return true;
  if (/[a-zA-Z]/.test(raw)) return false;
  const digits = normalizePhoneDigits(raw);
  return /^\d{10}$/.test(digits);
}

@Injectable()
export class BulkImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: RedisCacheService,
  ) {}

  async resolveSchoolId(currentUser: {
    role: Role;
    schoolId?: string;
  }): Promise<string> {
    if (
      currentUser.role !== Role.SCHOOL_ADMIN &&
      currentUser.role !== Role.SUPER_ADMIN
    ) {
      throw new ForbiddenException('Only School Admin or Super Admin can run bulk imports');
    }

    if (currentUser.schoolId) {
      return currentUser.schoolId;
    }

    const firstSchool = await this.prisma.school.findFirst({
      select: { id: true },
    });
    if (!firstSchool) {
      throw new BadRequestException('No school found for bulk import');
    }
    return firstSchool.id;
  }

  async dryRunUpload(
    entity: 'students' | 'teachers',
    file: {
      originalname?: string;
      mimetype?: string;
      size?: number;
      buffer?: Buffer;
    },
    currentUser: { role: Role; schoolId?: string },
  ): Promise<BulkDryRunResponse> {
    const schoolId = await this.resolveSchoolId(currentUser);
    const parsed = await parseSpreadsheetUpload(file);
    return this.validateRows(entity, parsed.rows, schoolId);
  }

  async validateRows(
    entity: 'students' | 'teachers',
    rawRows: Array<{ rowNumber?: number; data: Record<string, any> }>,
    schoolId: string,
  ): Promise<BulkDryRunResponse> {
    const [existingUsers, classes, existingStudents] = await Promise.all([
      this.prisma.user.findMany({
        select: { email: true, phone: true },
      }),
      entity === 'students'
        ? this.prisma.class.findMany({
            where: { schoolId },
            select: {
              id: true,
              name: true,
              sections: {
                select: { id: true, name: true, classId: true },
              },
            },
          })
        : Promise.resolve([]),
      entity === 'students'
        ? this.prisma.student.findMany({
            where: { schoolId },
            select: { classId: true, rollNumber: true },
          })
        : Promise.resolve([]),
    ]);

    const existingEmails = new Set(
      existingUsers
        .map((u) => String(u.email || '').trim().toLowerCase())
        .filter(Boolean),
    );
    const existingPhones = new Set(
      existingUsers
        .map((u) => normalizePhoneDigits(u.phone || ''))
        .filter(Boolean),
    );
    const existingClassRolls = new Set(
      existingStudents.map(
        (s) => `${s.classId}:${String(s.rollNumber).trim().toLowerCase()}`,
      ),
    );

    const seenEmails = new Set<string>();
    const seenPhones = new Set<string>();
    const seenClassRolls = new Set<string>();

    const results: BulkDryRunRowResult[] = [];

    for (let idx = 0; idx < rawRows.length; idx += 1) {
      const entry = rawRows[idx];
      const rowNumber = entry.rowNumber ?? idx + 2;
      const d = entry.data || {};
      const data: Record<string, string> = {};
      Object.entries(d).forEach(([k, v]) => {
        data[k] = v === undefined || v === null ? '' : String(v).trim();
      });

      if (data.dob) data.dob = normalizeDateCell(data.dob, true);
      if (data.admissionDate) {
        data.admissionDate = normalizeDateCell(data.admissionDate, true);
      }

      const errors: RowValidationError[] = [];

      const firstName = data.firstName || '';
      const lastName = data.lastName || '';
      const email = (data.email || '').toLowerCase();
      const phone = data.phone || '';
      const normalizedPhone = normalizePhoneDigits(phone);

      if (firstName.length < 2) {
        errors.push({ field: 'firstName', message: 'First name required (min 2 chars)' });
      }
      if (lastName.length < 2) {
        errors.push({ field: 'lastName', message: 'Last name required (min 2 chars)' });
      }

      if (!email || !EMAIL_REGEX.test(email)) {
        errors.push({ field: 'email', message: 'Invalid Email' });
      } else if (existingEmails.has(email) || seenEmails.has(email)) {
        errors.push({ field: 'email', message: 'Duplicate Email' });
      } else {
        seenEmails.add(email);
      }

      if (phone) {
        if (!isValidPhoneValue(phone)) {
          errors.push({ field: 'phone', message: 'Invalid Phone' });
        } else if (
          normalizedPhone &&
          (existingPhones.has(normalizedPhone) || seenPhones.has(normalizedPhone))
        ) {
          errors.push({ field: 'phone', message: 'Duplicate Phone' });
        } else if (normalizedPhone) {
          seenPhones.add(normalizedPhone);
        }
      }

      let resolvedClassId: string | undefined;
      let resolvedSectionId: string | undefined;

      if (entity === 'students') {
        const rollNumber = data.rollNumber || '';
        const genderRaw = (data.gender || 'MALE').toUpperCase();
        data.gender = genderRaw;

        if (!['MALE', 'FEMALE', 'OTHER'].includes(genderRaw)) {
          errors.push({ field: 'gender', message: 'Gender must be MALE, FEMALE, or OTHER' });
        }

        if (!data.dob) {
          errors.push({ field: 'dob', message: 'Date of Birth (dob) is required' });
        } else {
          try {
            validateStudentDates(data.dob, data.admissionDate || undefined);
          } catch (err: any) {
            const msg = err?.message || 'Invalid date';
            if (msg.toLowerCase().includes('admission')) {
              errors.push({ field: 'admissionDate', message: msg });
            } else {
              errors.push({ field: 'dob', message: msg });
            }
          }
        }

        const matchedClass = (classes as any[]).find(
          (c) =>
            (data.classId && c.id === data.classId) ||
            (data.className &&
              c.name.trim().toLowerCase() === data.className.toLowerCase()),
        );

        if (!matchedClass) {
          errors.push({
            field: 'className',
            message: data.className
              ? `Class "${data.className}" not found in school`
              : 'Class name is required',
          });
        } else {
          resolvedClassId = matchedClass.id;
          data.classId = matchedClass.id;
          data.className = matchedClass.name;

          if (data.sectionId || data.sectionName) {
            const matchedSection = matchedClass.sections.find(
              (s: any) =>
                (data.sectionId && s.id === data.sectionId) ||
                (data.sectionName &&
                  s.name.trim().toLowerCase() === data.sectionName.toLowerCase()),
            );
            if (!matchedSection) {
              errors.push({
                field: 'sectionName',
                message: `Section "${data.sectionName || data.sectionId}" does not belong to ${matchedClass.name}`,
              });
            } else {
              resolvedSectionId = matchedSection.id;
              data.sectionId = matchedSection.id;
              data.sectionName = matchedSection.name;
            }
          } else if (matchedClass.sections.length === 1) {
            resolvedSectionId = matchedClass.sections[0].id;
            data.sectionId = matchedClass.sections[0].id;
            data.sectionName = matchedClass.sections[0].name;
          } else if (matchedClass.sections.length > 1) {
            errors.push({
              field: 'sectionName',
              message: `Section is required for ${matchedClass.name}`,
            });
          }

          if (!rollNumber) {
            errors.push({ field: 'rollNumber', message: 'Roll number is required' });
          } else {
            const rollKey = `${matchedClass.id}:${rollNumber.toLowerCase()}`;
            if (existingClassRolls.has(rollKey) || seenClassRolls.has(rollKey)) {
              errors.push({ field: 'rollNumber', message: 'Duplicate Roll Number in Class' });
            } else {
              seenClassRolls.add(rollKey);
            }
          }
        }
      } else {
        // Teacher row checks
        if (!data.qualification || data.qualification.length < 2) {
          errors.push({
            field: 'qualification',
            message: 'Qualification is required',
          });
        }
        const expNum = Number(data.experience);
        if (
          data.experience === undefined ||
          data.experience === '' ||
          Number.isNaN(expNum) ||
          !Number.isInteger(expNum) ||
          expNum < 0 ||
          expNum > 60
        ) {
          errors.push({
            field: 'experience',
            message: 'Experience must be a whole number (0-60)',
          });
        }
      }

      results.push({
        rowNumber,
        status: errors.length === 0 ? 'valid' : 'error',
        data,
        errors,
        ...(resolvedClassId || resolvedSectionId
          ? { resolved: { classId: resolvedClassId, sectionId: resolvedSectionId } }
          : {}),
      });
    }

    const validCount = results.filter((r) => r.status === 'valid').length;
    const errorRows = results.filter((r) => r.status === 'error');
    const sampleErrors = errorRows
      .slice(0, 5)
      .map((r) => `Row ${r.rowNumber}: ${r.errors[0]?.message || 'Invalid data'}`);

    const headline =
      errorRows.length > 0
        ? `${validCount} rows valid hain, ${errorRows.length} rows mein error hai (${sampleErrors.join(', ')})`
        : `Sabhi ${validCount} rows valid hain! Confirm & Save karne ke liye ready hai.`;

    return {
      entity,
      summary: {
        total: results.length,
        validCount,
        errorCount: errorRows.length,
        headline,
        sampleErrors,
      },
      rows: results,
    };
  }

  async commitImport(
    entity: 'students' | 'teachers',
    rawRows: Array<{ rowNumber?: number; data: Record<string, any> }>,
    currentUser: { role: Role; schoolId?: string },
    skipInvalid = false,
  ) {
    const schoolId = await this.resolveSchoolId(currentUser);
    const validation = await this.validateRows(entity, rawRows, schoolId);

    if (!skipInvalid && validation.summary.errorCount > 0) {
      throw new BadRequestException({
        message: validation.summary.headline,
        validation,
      });
    }

    const validRows = validation.rows.filter((r) => r.status === 'valid');
    if (validRows.length === 0) {
      throw new BadRequestException('No valid rows available to import');
    }

    const defaultPasswordPlain = entity === 'students' ? 'Student@123' : 'Teacher@123';
    const defaultPasswordHash = await bcrypt.hash(defaultPasswordPlain, 10);

    const createdIds = await this.prisma.$transaction(async (tx) => {
      const ids: string[] = [];

      for (const row of validRows) {
        const d = row.data;
        const passwordHash = d.password
          ? await bcrypt.hash(d.password, 10)
          : defaultPasswordHash;

        if (entity === 'students') {
          const user = await tx.user.create({
            data: {
              email: d.email.toLowerCase(),
              password: passwordHash,
              firstName: d.firstName,
              lastName: d.lastName,
              phone: d.phone ? normalizePhoneDigits(d.phone) : null,
              role: Role.STUDENT,
              schoolId,
            },
          });

          const student = await tx.student.create({
            data: {
              userId: user.id,
              rollNumber: d.rollNumber,
              gender: (d.gender as Gender) || Gender.MALE,
              dob: new Date(d.dob),
              schoolId,
              classId: row.resolved!.classId!,
              sectionId: row.resolved?.sectionId || null,
            },
          });
          ids.push(student.id);
        } else {
          const user = await tx.user.create({
            data: {
              email: d.email.toLowerCase(),
              password: passwordHash,
              firstName: d.firstName,
              lastName: d.lastName,
              phone: d.phone ? normalizePhoneDigits(d.phone) : null,
              role: Role.TEACHER,
              schoolId,
            },
          });

          const teacher = await tx.teacher.create({
            data: {
              userId: user.id,
              qualification: d.qualification,
              experience: Number(d.experience),
              schoolId,
            },
          });
          ids.push(teacher.id);
        }
      }

      return ids;
    });

    await Promise.all([
      this.cache.delByPrefix('students:'),
      this.cache.delByPrefix('teachers:'),
      this.cache.delByPrefix('dashboard:'),
    ]);

    return {
      importedCount: createdIds.length,
      skippedCount: validation.summary.errorCount,
      entity,
      message: `${createdIds.length} ${entity} successfully import ho gaye!`,
    };
  }
}
