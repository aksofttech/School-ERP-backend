import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FeeStatus, Role } from '@prisma/client';
import * as crypto from 'crypto';
import * as fs from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { JOB_NAMES, QUEUE_NAMES } from '../queue/queue.constants';
import { QueueService } from '../queue/queue.service';
import { R2StorageService } from '../common/storage/r2-storage.service';
import {
  buildStudentPhotoR2Keys,
  processIdCardPortraitPhoto,
  resolveStudentPhotoPath,
} from '../common/utils/image-processor';
import {
  ApproveExamFormDto,
  BulkAdmitCardsDto,
  PayExamFormDto,
  RejectExamFormDto,
  SaveExamRoomDto,
  SubmitExamFormDto,
  UpdateStudentCardMetaDto,
} from './dto/exam-form.dto';
import {
  AdmitCardPdfData,
  Cr80IdCardData,
  renderAdmitCardsPdfBuffer,
  renderAdmitCardsPdfToFile,
  renderCr80IdCardsPdfBuffer,
  renderCr80IdCardsPdfToFile,
} from './exam-docs-pdf.renderer';
import {
  ExamFormRecord,
  ExamRoomConfig,
  QueuedBulkExamDocsPayload,
  StudentCardMetadata,
} from './exam-forms.types';

const SECURE_UPLOAD_ROOT = join(process.cwd(), 'uploads', 'secure');
const DEFAULT_EXAM_FEE_INR = 500;
const DEFAULT_TIME_SLOT = '09:30 AM - 12:30 PM';

const DEFAULT_EXAM_ROOMS: Array<{ name: string; capacity: number; building: string }> = [
  { name: 'Room 101', capacity: 30, building: 'Main Academic Block' },
  { name: 'Room 102', capacity: 30, building: 'Main Academic Block' },
  { name: 'Room 103', capacity: 30, building: 'Main Academic Block' },
  { name: 'Exam Hall A', capacity: 60, building: 'Senior Wing' },
];

export interface AuthUserContext {
  userId: string;
  role: Role;
  schoolId?: string;
}

function sanitizeSegment(value: string): string {
  return String(value || 'default').replace(/[^a-zA-Z0-9_-]/g, '');
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

@Injectable()
export class ExamFormsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    @Optional() private readonly queueService?: QueueService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly r2Storage?: R2StorageService,
  ) {}

  private async resolveStudentPhotoUrl(
    schoolId: string,
    studentId: string,
    meta?: StudentCardMetadata,
    form?: Partial<ExamFormRecord>,
  ): Promise<string> {
    if (this.r2Storage?.isEnabled()) {
      const candidateKey =
        form?.photoKey ||
        meta?.photoKey ||
        buildStudentPhotoR2Keys(schoolId, studentId).photoKey;
      const hasR2 =
        Boolean(form?.photoKey || meta?.photoKey) ||
        (await this.r2Storage.exists(candidateKey).catch(() => false));
      if (hasR2) {
        const url = await this.r2Storage.resolveAccessibleUrl(candidateKey, {
          inline: true,
          contentType: 'image/png',
        });
        if (url) return url;
      }
    }

    const diskPhoto = resolveStudentPhotoPath(schoolId, studentId);
    return (
      form?.photoUrl ||
      meta?.photoUrl ||
      (diskPhoto
        ? `/uploads/photos/${sanitizeSegment(schoolId)}/${sanitizeSegment(studentId)}.png`
        : '')
    );
  }

  private async resolveStudentPhotoAsset(
    schoolId: string,
    studentId: string,
    meta?: StudentCardMetadata,
  ): Promise<{ photoPath: string | null; photoBuffer: Buffer | null }> {
    const diskPath = resolveStudentPhotoPath(schoolId, studentId);
    if (diskPath) {
      return { photoPath: diskPath, photoBuffer: null };
    }

    if (this.r2Storage?.isEnabled()) {
      const key =
        meta?.photoKey || buildStudentPhotoR2Keys(schoolId, studentId).photoKey;
      const buffer = await this.r2Storage.getObjectBuffer(key).catch(() => null);
      if (buffer) {
        return { photoPath: null, photoBuffer: buffer };
      }
    }

    return { photoPath: null, photoBuffer: null };
  }

  private getSigningSecret(): string {
    return (
      this.configService.get<string>('JWT_SECRET') ||
      process.env.JWT_SECRET ||
      'educore-exam-verify-secret'
    );
  }

  private getFrontendBaseUrl(): string {
    return (
      this.configService.get<string>('FRONTEND_URL') ||
      process.env.FRONTEND_URL ||
      'http://localhost:3001'
    ).replace(/\/$/, '');
  }

  async resolveSchoolId(requester: { role: Role; schoolId?: string }): Promise<string> {
    if (requester.schoolId) {
      return requester.schoolId;
    }
    const firstSchool = await this.prisma.school.findFirst({ select: { id: true } });
    if (firstSchool) {
      return firstSchool.id;
    }
    throw new ForbiddenException('User must be associated with a school');
  }

  private async assertStudentAccess(
    studentId: string,
    requester: AuthUserContext,
  ) {
    const student = await this.prisma.student.findUnique({
      where: { id: studentId },
      include: {
        user: { select: { id: true, firstName: true, lastName: true, phone: true, email: true } },
        class: { select: { id: true, name: true } },
        section: { select: { id: true, name: true } },
        school: { select: { id: true, name: true, code: true, address: true, phone: true } },
        parents: {
          include: {
            user: { select: { id: true, firstName: true, lastName: true, phone: true } },
          },
        },
      },
    });

    if (!student) {
      throw new NotFoundException('Student not found');
    }

    if (requester.schoolId && student.schoolId !== requester.schoolId) {
      throw new ForbiddenException('Access denied to student outside your school');
    }

    if (requester.role === Role.STUDENT && student.userId !== requester.userId) {
      throw new ForbiddenException('You can only access your own records');
    }

    if (
      requester.role === Role.PARENT &&
      !student.parents.some((p) => p.userId === requester.userId)
    ) {
      throw new ForbiddenException('You can only access records for your linked children');
    }

    return student;
  }

  private signAdmitToken(form: {
    id: string;
    studentId: string;
    examId: string;
    schoolId: string;
  }): string {
    const payload = Buffer.from(
      JSON.stringify({
        f: form.id,
        s: form.studentId,
        e: form.examId,
        sc: form.schoolId,
        iat: Date.now(),
      }),
    ).toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.getSigningSecret())
      .update(payload)
      .digest('hex');
    return `${payload}.${sig}`;
  }

  private verifyTokenSignature(
    token: string,
  ): { f: string; s: string; e: string; sc: string; iat: number } | null {
    const parts = String(token || '').split('.');
    if (parts.length !== 2) return null;
    const [payload, providedSig] = parts;
    if (!payload || !providedSig) return null;

    const expectedSig = crypto
      .createHmac('sha256', this.getSigningSecret())
      .update(payload)
      .digest('hex');

    const a = Buffer.from(providedSig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }

    try {
      return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
  }

  private buildVerifyUrl(token: string): string {
    return `${this.getFrontendBaseUrl()}/verify/admit-card?token=${encodeURIComponent(token)}`;
  }

  private async upsertKeyedLog(
    level: string,
    prefix: string,
    payload: any,
  ): Promise<void> {
    const serialized = `${prefix}${JSON.stringify(payload)}`;
    await this.prisma.$transaction(async (tx) => {
      await tx.systemLog.deleteMany({
        where: { level, message: { startsWith: prefix } },
      });
      await tx.systemLog.create({
        data: { level, message: serialized },
      });
    });
  }

  private parsePrefixedLogs<T>(
    logs: Array<{ message: string }>,
    regex: RegExp,
    expectedSchoolId: string,
    keyFn: (parsed: T) => string,
  ): T[] {
    const map = new Map<string, T>();
    for (const log of logs) {
      const m = log.message.match(regex);
      if (!m || m[1] !== expectedSchoolId) continue;
      try {
        const parsed = JSON.parse(m[m.length - 1]) as T;
        const key = keyFn(parsed);
        if (!map.has(key)) {
          map.set(key, parsed);
        }
      } catch {
        // Ignore malformed log record
      }
    }
    return Array.from(map.values());
  }

  private async listFormsForSchool(schoolId: string): Promise<ExamFormRecord[]> {
    const logs = await this.prisma.systemLog.findMany({
      where: {
        level: 'EXAM_FORM',
        message: { startsWith: `[EXAM_FORM|${schoolId}|` },
      },
      orderBy: { createdAt: 'desc' },
      take: 1000,
    });
    return this.parsePrefixedLogs<ExamFormRecord>(
      logs,
      /^\[EXAM_FORM\|([^|]+)\|([^|]+)\]\|([\s\S]+)$/,
      schoolId,
      (item) => item.id,
    );
  }

  private async saveFormRecord(record: ExamFormRecord): Promise<void> {
    const prefix = `[EXAM_FORM|${record.schoolId}|${record.id}]|`;
    await this.upsertKeyedLog('EXAM_FORM', prefix, record);
  }

  private async getStudentCardMetaMap(
    schoolId: string,
  ): Promise<Map<string, StudentCardMetadata>> {
    const logs = await this.prisma.systemLog.findMany({
      where: {
        level: 'STUDENT_CARD_META',
        message: { startsWith: `[STUDENT_CARD_META|${schoolId}|` },
      },
      orderBy: { createdAt: 'desc' },
      take: 1000,
    });
    const list = this.parsePrefixedLogs<StudentCardMetadata>(
      logs,
      /^\[STUDENT_CARD_META\|([^|]+)\|([^|]+)\]\|([\s\S]+)$/,
      schoolId,
      (item) => item.studentId,
    );
    return new Map(list.map((m) => [m.studentId, m]));
  }

  private async upsertStudentCardMeta(
    schoolId: string,
    studentId: string,
    patch: Partial<StudentCardMetadata>,
  ): Promise<StudentCardMetadata> {
    const map = await this.getStudentCardMetaMap(schoolId);
    const existing = map.get(studentId) || {
      studentId,
      schoolId,
      updatedAt: new Date().toISOString(),
    };
    const next: StudentCardMetadata = {
      ...existing,
      ...patch,
      studentId,
      schoolId,
      updatedAt: new Date().toISOString(),
    };
    await this.upsertKeyedLog(
      'STUDENT_CARD_META',
      `[STUDENT_CARD_META|${schoolId}|${studentId}]|`,
      next,
    );
    return next;
  }

  async listRooms(requester: AuthUserContext, date?: string, timeSlot?: string) {
    const schoolId = await this.resolveSchoolId(requester);
    const logs = await this.prisma.systemLog.findMany({
      where: {
        level: 'EXAM_ROOM',
        message: { startsWith: `[EXAM_ROOM|${schoolId}|` },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });

    let rooms = this.parsePrefixedLogs<ExamRoomConfig>(
      logs,
      /^\[EXAM_ROOM\|([^|]+)\|([^|]+)\]\|([\s\S]+)$/,
      schoolId,
      (r) => r.name.toLowerCase(),
    );

    if (rooms.length === 0) {
      rooms = DEFAULT_EXAM_ROOMS.map((d, idx) => ({
        id: `default-${idx + 1}`,
        schoolId,
        name: d.name,
        capacity: d.capacity,
        building: d.building,
      }));
    }

    const forms = await this.listFormsForSchool(schoolId);
    const exams = await this.prisma.exam.findMany({
      where: { class: { schoolId } },
      select: { id: true, date: true },
    });
    const examDateById = new Map(
      exams.map((e) => [e.id, e.date.toISOString().slice(0, 10)]),
    );

    const targetDate = date ? String(date).slice(0, 10) : null;
    const targetSlot = timeSlot || null;

    return rooms
      .map((room) => {
        const occupied = forms.filter((f) => {
          if (f.status !== 'APPROVED') return false;
          if ((f.roomNumber || '').toLowerCase() !== room.name.toLowerCase()) {
            return false;
          }
          if (targetDate && examDateById.get(f.examId) !== targetDate) {
            return false;
          }
          if (targetSlot && f.timeSlot !== targetSlot) {
            return false;
          }
          return true;
        }).length;

        return {
          ...room,
          occupied,
          available: Math.max(0, room.capacity - occupied),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async saveRoom(dto: SaveExamRoomDto, requester: AuthUserContext) {
    if (requester.role !== Role.SCHOOL_ADMIN && requester.role !== Role.SUPER_ADMIN) {
      throw new ForbiddenException('Only admins can manage exam rooms');
    }
    const schoolId = await this.resolveSchoolId(requester);
    const cleanName = dto.name.trim();
    const slug = sanitizeSegment(cleanName.toLowerCase().replace(/\s+/g, '-'));
    const room: ExamRoomConfig = {
      id: `room-${slug}`,
      schoolId,
      name: cleanName,
      capacity: dto.capacity,
      building: dto.building?.trim() || 'Main Academic Block',
    };
    await this.upsertKeyedLog(
      'EXAM_ROOM',
      `[EXAM_ROOM|${schoolId}|${slug}]|`,
      room,
    );
    return room;
  }

  async uploadStudentPhoto(
    studentId: string,
    file: any,
    requester: AuthUserContext,
  ) {
    if (!file || !file.mimetype?.startsWith('image/')) {
      throw new BadRequestException('Please upload a valid JPEG or PNG student photo');
    }
    const student = await this.assertStudentAccess(studentId, requester);
    const useR2 = Boolean(this.r2Storage?.isEnabled());
    const processed = await processIdCardPortraitPhoto(
      file.buffer,
      student.schoolId,
      student.id,
      { writeToDisk: !useR2 },
    );

    let storedKey = processed.pngPath;
    let storedPhotoUrl = processed.photoUrl;
    let storedThumbUrl = processed.thumbnailUrl;

    if (useR2 && this.r2Storage) {
      const [photoUpload, thumbUpload] = await Promise.all([
        this.r2Storage.uploadBuffer(
          processed.photoKey,
          processed.pngBuffer,
          'image/png',
          {
            cacheControl: 'public, max-age=604800',
            metadata: { studentId: student.id, schoolId: student.schoolId },
          },
        ),
        this.r2Storage.uploadBuffer(
          processed.thumbKey,
          processed.thumbWebpBuffer,
          'image/webp',
          {
            cacheControl: 'public, max-age=604800',
            metadata: { studentId: student.id, schoolId: student.schoolId },
          },
        ),
      ]);
      storedKey = photoUpload.key;
      storedPhotoUrl = photoUpload.publicUrl || photoUpload.url;
      storedThumbUrl = thumbUpload.publicUrl || thumbUpload.url;
    }

    await this.prisma.document.create({
      data: {
        studentId: student.id,
        fileName: `${student.rollNumber}_portrait.png`,
        fileType: 'image/png',
        documentType: 'ID_PROOF',
        description: 'Cropped 1:1.2 Portrait Photo for Exam Form & CR80 ID Card',
        s3Key: storedKey,
        s3Url: storedPhotoUrl,
        fileSize: processed.pngBuffer.length,
        uploadedBy: requester.userId,
        schoolId: student.schoolId,
      },
    });

    await this.upsertStudentCardMeta(student.schoolId, student.id, {
      photoUrl: storedPhotoUrl,
      ...(useR2 ? { photoKey: storedKey } : {}),
    });

    return {
      studentId: student.id,
      photoUrl: storedPhotoUrl,
      thumbnailUrl: storedThumbUrl,
      ...(useR2 ? { photoKey: storedKey } : {}),
      dimensions: { width: processed.width, height: processed.height },
      aspectRatio: '1:1.2',
    };
  }

  async updateStudentCardMeta(
    studentId: string,
    dto: UpdateStudentCardMetaDto,
    requester: AuthUserContext,
  ) {
    const student = await this.assertStudentAccess(studentId, requester);
    return this.upsertStudentCardMeta(student.schoolId, student.id, {
      ...(dto.bloodGroup !== undefined ? { bloodGroup: dto.bloodGroup.trim().toUpperCase() } : {}),
      ...(dto.emergencyPhone !== undefined ? { emergencyPhone: dto.emergencyPhone.trim() } : {}),
      ...(dto.parentName !== undefined ? { parentName: dto.parentName.trim() } : {}),
    });
  }

  async getEligibleContext(requester: AuthUserContext) {
    const schoolId = await this.resolveSchoolId(requester);
    let students: any[] = [];

    if (requester.role === Role.PARENT) {
      const parent = await this.prisma.parent.findFirst({
        where: { userId: requester.userId },
        include: {
          students: {
            include: {
              user: { select: { firstName: true, lastName: true, phone: true } },
              class: { select: { id: true, name: true } },
              section: { select: { id: true, name: true } },
            },
          },
        },
      });
      students = parent?.students || [];
    } else if (requester.role === Role.STUDENT) {
      students = await this.prisma.student.findMany({
        where: { userId: requester.userId },
        include: {
          user: { select: { firstName: true, lastName: true, phone: true } },
          class: { select: { id: true, name: true } },
          section: { select: { id: true, name: true } },
        },
      });
    } else {
      students = await this.prisma.student.findMany({
        where: { schoolId },
        take: 100,
        orderBy: [{ class: { name: 'asc' } }, { rollNumber: 'asc' }],
        include: {
          user: { select: { firstName: true, lastName: true, phone: true } },
          class: { select: { id: true, name: true } },
          section: { select: { id: true, name: true } },
        },
      });
    }

    const classIds = Array.from(new Set(students.map((s) => s.classId)));
    const [exams, subjects, metaMap, forms, rooms] = await Promise.all([
      classIds.length > 0
        ? this.prisma.exam.findMany({
            where: { classId: { in: classIds } },
            orderBy: { date: 'asc' },
            include: { class: { select: { id: true, name: true } } },
          })
        : Promise.resolve([]),
      this.prisma.subject.findMany({
        where: { schoolId },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, code: true },
      }),
      this.getStudentCardMetaMap(schoolId),
      this.listFormsForSchool(schoolId),
      this.listRooms(requester),
    ]);

    const studentIds = new Set(students.map((s) => s.id));
    const scopedForms =
      requester.role === Role.PARENT || requester.role === Role.STUDENT
        ? forms.filter((f) => studentIds.has(f.studentId))
        : forms;

    return {
      defaultExamFee: DEFAULT_EXAM_FEE_INR,
      defaultTimeSlot: DEFAULT_TIME_SLOT,
      students: await Promise.all(
        students.map(async (s) => {
          const meta = metaMap.get(s.id);
          const photoUrl = await this.resolveStudentPhotoUrl(
            schoolId,
            s.id,
            meta,
          );
          return {
            id: s.id,
            name: `${s.user.firstName} ${s.user.lastName}`.trim(),
            rollNumber: s.rollNumber,
            classId: s.classId,
            className: `${s.class?.name || ''}${s.section?.name ? ` - ${s.section.name}` : ''}`,
            phone: s.user.phone || '',
            bloodGroup: meta?.bloodGroup || '',
            photoUrl,
          };
        }),
      ),
      exams: exams.map((e) => ({
        id: e.id,
        name: e.name,
        type: e.type,
        date: e.date,
        classId: e.classId,
        className: e.class?.name || '',
        totalMarks: e.totalMarks,
        passingMarks: e.passingMarks,
      })),
      subjects,
      forms: scopedForms,
      rooms,
    };
  }

  async submitExamForm(dto: SubmitExamFormDto, requester: AuthUserContext) {
    const student = await this.assertStudentAccess(dto.studentId, requester);
    const exam = await this.prisma.exam.findUnique({
      where: { id: dto.examId },
      include: { class: { select: { id: true, name: true, schoolId: true } } },
    });

    if (!exam || exam.class.schoolId !== student.schoolId) {
      throw new NotFoundException('Examination not found in your school');
    }

    const existingForms = await this.listFormsForSchool(student.schoolId);
    const activeExisting = existingForms.find(
      (f) =>
        f.studentId === student.id &&
        f.examId === exam.id &&
        f.status !== 'REJECTED',
    );
    if (activeExisting) {
      throw new BadRequestException(
        `Exam form already submitted (Status: ${activeExisting.status})`,
      );
    }

    const feeAmount =
      dto.examFeeAmount !== undefined ? Number(dto.examFeeAmount) : DEFAULT_EXAM_FEE_INR;

    let feeRecordId: string | undefined;
    if (feeAmount > 0) {
      const dueDate = exam.date > new Date() ? exam.date : new Date(Date.now() + 86400000);
      const fee = await this.prisma.fee.create({
        data: {
          studentId: student.id,
          amount: feeAmount,
          status: FeeStatus.PENDING,
          dueDate,
        },
      });
      feeRecordId = fee.id;
    }

    const diskPhoto = resolveStudentPhotoPath(student.schoolId, student.id);
    const defaultPhotoUrl = diskPhoto
      ? `/uploads/photos/${sanitizeSegment(student.schoolId)}/${sanitizeSegment(student.id)}.png`
      : undefined;

    if (dto.bloodGroup || dto.emergencyPhone || dto.photoUrl) {
      await this.upsertStudentCardMeta(student.schoolId, student.id, {
        ...(dto.bloodGroup ? { bloodGroup: dto.bloodGroup.trim().toUpperCase() } : {}),
        ...(dto.emergencyPhone ? { emergencyPhone: dto.emergencyPhone.trim() } : {}),
        ...(dto.photoUrl || defaultPhotoUrl ? { photoUrl: dto.photoUrl || defaultPhotoUrl } : {}),
      });
    }

    const now = new Date().toISOString();
    const record: ExamFormRecord = {
      id: crypto.randomUUID(),
      schoolId: student.schoolId,
      studentId: student.id,
      examId: exam.id,
      submittedByUserId: requester.userId,
      subjects: dto.subjects.map((s) => s.trim()).filter(Boolean),
      photoUrl: dto.photoUrl || defaultPhotoUrl,
      bloodGroup: dto.bloodGroup?.trim().toUpperCase(),
      emergencyPhone: dto.emergencyPhone?.trim() || student.user.phone || undefined,
      examFeeAmount: feeAmount,
      feeId: feeRecordId,
      paymentStatus: feeAmount > 0 ? 'PENDING' : 'PAID',
      status: feeAmount > 0 ? 'PENDING_PAYMENT' : 'PENDING_APPROVAL',
      timeSlot: dto.timeSlot || DEFAULT_TIME_SLOT,
      createdAt: now,
      updatedAt: now,
    };

    await this.saveFormRecord(record);
    return record;
  }

  async payExamForm(formId: string, dto: PayExamFormDto, requester: AuthUserContext) {
    const schoolId = await this.resolveSchoolId(requester);
    const forms = await this.listFormsForSchool(schoolId);
    const form = forms.find((f) => f.id === formId);
    if (!form) {
      throw new NotFoundException('Exam form not found');
    }

    await this.assertStudentAccess(form.studentId, requester);

    if (form.paymentStatus === 'PAID') {
      return form;
    }

    if (form.feeId) {
      await this.prisma.fee
        .update({
          where: { id: form.feeId },
          data: { status: FeeStatus.PAID },
        })
        .catch(() => undefined);
    }

    const updated: ExamFormRecord = {
      ...form,
      paymentStatus: 'PAID',
      paymentMethod: dto.paymentMethod || 'Razorpay Test',
      transactionRef:
        dto.transactionRef?.trim() ||
        `TXN-EXM-${Date.now().toString().slice(-6)}`,
      paidAt: new Date().toISOString(),
      status: 'PENDING_APPROVAL',
      updatedAt: new Date().toISOString(),
    };

    await this.saveFormRecord(updated);
    return updated;
  }

  async listExamForms(
    query: { status?: string; examId?: string; classId?: string },
    requester: AuthUserContext,
  ) {
    const schoolId = await this.resolveSchoolId(requester);
    const forms = await this.listFormsForSchool(schoolId);

    const [students, exams, metaMap] = await Promise.all([
      this.prisma.student.findMany({
        where: { schoolId },
        include: {
          user: { select: { id: true, firstName: true, lastName: true, phone: true } },
          class: { select: { id: true, name: true } },
          section: { select: { id: true, name: true } },
          parents: {
            include: {
              user: { select: { id: true, firstName: true, lastName: true } },
            },
          },
        },
      }),
      this.prisma.exam.findMany({
        where: { class: { schoolId } },
        select: { id: true, name: true, type: true, date: true, totalMarks: true },
      }),
      this.getStudentCardMetaMap(schoolId),
    ]);

    const studentMap = new Map(students.map((s) => [s.id, s]));
    const examMap = new Map(exams.map((e) => [e.id, e]));

    const filtered = forms.filter((f) => {
      const student = studentMap.get(f.studentId);
      if (!student) return false;
      if (requester.role === Role.STUDENT && student.userId !== requester.userId) {
        return false;
      }
      if (
        requester.role === Role.PARENT &&
        !student.parents.some((p) => p.userId === requester.userId)
      ) {
        return false;
      }
      if (query.status && query.status !== 'ALL' && f.status !== query.status) {
        return false;
      }
      if (query.examId && f.examId !== query.examId) {
        return false;
      }
      if (query.classId && student.classId !== query.classId) {
        return false;
      }
      return true;
    });

    const enriched = await Promise.all(
      filtered.map(async (f) => {
        const st = studentMap.get(f.studentId)!;
        const ex = examMap.get(f.examId);
        const meta = metaMap.get(f.studentId);
        const primaryParent = st.parents?.[0];
        const photoUrl = await this.resolveStudentPhotoUrl(
          schoolId,
          f.studentId,
          meta,
          f,
        );
        return {
          ...f,
          studentName: `${st.user.firstName} ${st.user.lastName}`.trim(),
          rollNumber: st.rollNumber,
          classId: st.classId,
          className: `${st.class?.name || ''}${st.section?.name ? ` - ${st.section.name}` : ''}`,
          parentName: primaryParent
            ? primaryParent.fatherName ||
              `${primaryParent.user.firstName} ${primaryParent.user.lastName}`.trim()
            : 'Guardian',
          examName: ex?.name || 'Examination',
          examType: ex?.type || 'TERM',
          examDate: ex?.date || f.createdAt,
          photoUrl,
          bloodGroup: f.bloodGroup || meta?.bloodGroup || '',
        };
      }),
    );

    return {
      forms: enriched,
      summary: {
        total: enriched.length,
        pendingPayment: enriched.filter((x) => x.status === 'PENDING_PAYMENT').length,
        pendingApproval: enriched.filter((x) => x.status === 'PENDING_APPROVAL').length,
        approved: enriched.filter((x) => x.status === 'APPROVED').length,
        rejected: enriched.filter((x) => x.status === 'REJECTED').length,
      },
    };
  }

  private async validateAndAllocateRoom(
    schoolId: string,
    examId: string,
    examDate: Date,
    timeSlot: string,
    currentFormId: string,
    requestedRoom: string | undefined,
    autoAssignRoom: boolean,
  ): Promise<{ roomNumber: string; seatNumber: string }> {
    const dateKey = examDate.toISOString().slice(0, 10);
    const rooms = await this.listRooms(
      { userId: 'system', role: Role.SCHOOL_ADMIN, schoolId },
      dateKey,
      timeSlot,
    );

    const allForms = await this.listFormsForSchool(schoolId);
    const exams = await this.prisma.exam.findMany({
      where: { class: { schoolId } },
      select: { id: true, date: true },
    });
    const examDates = new Map(
      exams.map((e) => [e.id, e.date.toISOString().slice(0, 10)]),
    );

    const countInRoom = (roomName: string) =>
      allForms.filter(
        (f) =>
          f.id !== currentFormId &&
          f.status === 'APPROVED' &&
          examDates.get(f.examId) === dateKey &&
          f.timeSlot === timeSlot &&
          (f.roomNumber || '').toLowerCase() === roomName.toLowerCase(),
      ).length;

    if (requestedRoom && requestedRoom.trim()) {
      const targetName = requestedRoom.trim();
      const matchedRoom = rooms.find(
        (r) => r.name.toLowerCase() === targetName.toLowerCase(),
      );
      const capacity = matchedRoom?.capacity ?? 30;
      const occupied = countInRoom(targetName);

      if (occupied >= capacity) {
        throw new BadRequestException(
          `Room "${targetName}" is full (${occupied}/${capacity}) for ${dateKey} (${timeSlot}). Select another room or increase capacity.`,
        );
      }

      const prefix = targetName.replace(/[^A-Za-z0-9]/g, '').slice(0, 6).toUpperCase() || 'RM';
      return {
        roomNumber: matchedRoom?.name || targetName,
        seatNumber: `${prefix}-${String(occupied + 1).padStart(2, '0')}`,
      };
    }

    if (!autoAssignRoom) {
      throw new BadRequestException('Please select an exam room');
    }

    for (const room of rooms) {
      const occupied = countInRoom(room.name);
      if (occupied < room.capacity) {
        const prefix =
          room.name.replace(/[^A-Za-z0-9]/g, '').slice(0, 6).toUpperCase() || 'RM';
        return {
          roomNumber: room.name,
          seatNumber: `${prefix}-${String(occupied + 1).padStart(2, '0')}`,
        };
      }
    }

    throw new BadRequestException(
      `All exam rooms are at full capacity for ${dateKey} (${timeSlot}). Add a new room first.`,
    );
  }

  async approveExamForm(
    formId: string,
    dto: ApproveExamFormDto,
    adminUser: AuthUserContext,
  ) {
    if (adminUser.role !== Role.SCHOOL_ADMIN && adminUser.role !== Role.SUPER_ADMIN) {
      throw new ForbiddenException('Only SCHOOL_ADMIN or SUPER_ADMIN can approve exam forms');
    }

    const schoolId = await this.resolveSchoolId(adminUser);
    const forms = await this.listFormsForSchool(schoolId);
    const form = forms.find((f) => f.id === formId);
    if (!form) {
      throw new NotFoundException('Exam form not found');
    }

    if (form.paymentStatus !== 'PAID') {
      throw new BadRequestException(
        'Cannot approve exam form until exam fee payment is completed',
      );
    }

    const exam = await this.prisma.exam.findUnique({ where: { id: form.examId } });
    if (!exam) {
      throw new NotFoundException('Linked examination not found');
    }

    const effectiveSlot = dto.timeSlot || form.timeSlot || DEFAULT_TIME_SLOT;
    const { roomNumber, seatNumber } = await this.validateAndAllocateRoom(
      schoolId,
      form.examId,
      exam.date,
      effectiveSlot,
      form.id,
      dto.roomNumber,
      dto.autoAssignRoom !== false,
    );

    const admitToken = this.signAdmitToken({
      id: form.id,
      studentId: form.studentId,
      examId: form.examId,
      schoolId,
    });

    const safeSchool = sanitizeSegment(schoolId);
    const fileName = `admit-card-${sanitizeSegment(form.id)}.pdf`;
    const admitCardKey = `schools/${safeSchool}/admit-cards/${fileName}`;

    const approvedRecord: ExamFormRecord = {
      ...form,
      status: 'APPROVED',
      roomNumber,
      seatNumber,
      timeSlot: effectiveSlot,
      admitToken,
      admitCardFileName: fileName,
      ...(this.r2Storage?.isEnabled() ? { admitCardKey } : {}),
      admitCardUrl: `/exam-forms/${form.id}/admit-card`,
      reviewedByUserId: adminUser.userId,
      reviewedAt: new Date().toISOString(),
      remarks: dto.remarks,
      updatedAt: new Date().toISOString(),
    };

    await this.saveFormRecord(approvedRecord);

    // Auto-generate Admit Card PDF immediately upon approval
    const admitData = await this.buildAdmitCardPdfData(approvedRecord, exam);
    if (this.r2Storage?.isEnabled()) {
      const pdfBuffer = await renderAdmitCardsPdfBuffer([admitData]);
      await this.r2Storage.uploadBuffer(admitCardKey, pdfBuffer, 'application/pdf', {
        cacheControl: 'private, max-age=86400',
        contentDisposition: `inline; filename="${fileName}"`,
        metadata: {
          formId: form.id,
          studentId: form.studentId,
          examId: form.examId,
          schoolId,
        },
      });
    } else {
      const secureDir = join(SECURE_UPLOAD_ROOT, safeSchool);
      await fs.promises.mkdir(secureDir, { recursive: true });
      const filePath = join(secureDir, fileName);
      await renderAdmitCardsPdfToFile([admitData], filePath);
    }

    // Notify submitting Parent/User & Student that Admit Card is unlocked
    if (this.notificationsService) {
      const student = await this.prisma.student.findUnique({
        where: { id: form.studentId },
        select: { userId: true, parents: { select: { userId: true } } },
      });
      const recipientIds = Array.from(
        new Set([
          form.submittedByUserId,
          student?.userId,
          ...(student?.parents?.map((p) => p.userId) || []),
        ].filter((v): v is string => Boolean(v))),
      );

      await Promise.all(
        recipientIds.map((uid) =>
          this.notificationsService!
            .create({
              userId: uid,
              schoolId,
              title: `Admit Card Approved: ${exam.name}`,
              message: `Exam form approved! Room ${roomNumber} (Seat ${seatNumber}). Download: /exam-forms/${form.id}/admit-card`,
              type: 'EXAM',
            })
            .catch(() => undefined),
        ),
      );
    }

    return approvedRecord;
  }

  async rejectExamForm(
    formId: string,
    dto: RejectExamFormDto,
    adminUser: AuthUserContext,
  ) {
    if (adminUser.role !== Role.SCHOOL_ADMIN && adminUser.role !== Role.SUPER_ADMIN) {
      throw new ForbiddenException('Only admins can reject exam forms');
    }

    const schoolId = await this.resolveSchoolId(adminUser);
    const forms = await this.listFormsForSchool(schoolId);
    const form = forms.find((f) => f.id === formId);
    if (!form) {
      throw new NotFoundException('Exam form not found');
    }

    const rejected: ExamFormRecord = {
      ...form,
      status: 'REJECTED',
      remarks: dto.remarks,
      reviewedByUserId: adminUser.userId,
      reviewedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await this.saveFormRecord(rejected);
    return rejected;
  }

  private async buildAdmitCardPdfData(
    form: ExamFormRecord,
    examEntity?: any,
  ): Promise<AdmitCardPdfData> {
    const [student, exam, metaMap] = await Promise.all([
      this.prisma.student.findUnique({
        where: { id: form.studentId },
        include: {
          user: { select: { firstName: true, lastName: true } },
          class: { select: { name: true } },
          section: { select: { name: true } },
          school: true,
          parents: {
            include: { user: { select: { firstName: true, lastName: true } } },
          },
        },
      }),
      examEntity
        ? Promise.resolve(examEntity)
        : this.prisma.exam.findUnique({ where: { id: form.examId } }),
      this.getStudentCardMetaMap(form.schoolId),
    ]);

    if (!student || !exam) {
      throw new NotFoundException('Student or Examination record missing');
    }

    const meta = metaMap.get(student.id);
    const parent = student.parents?.[0];
    const parentName =
      meta?.parentName ||
      parent?.fatherName ||
      (parent ? `${parent.user.firstName} ${parent.user.lastName}`.trim() : 'Guardian');

    const token =
      form.admitToken ||
      this.signAdmitToken({
        id: form.id,
        studentId: form.studentId,
        examId: form.examId,
        schoolId: form.schoolId,
      });

    const examDateLabel = new Date(exam.date).toLocaleDateString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });

    const roomLabel = form.roomNumber || 'Room 101';
    const seatLabel = form.seatNumber || 'SEAT-01';

    const photoAsset = await this.resolveStudentPhotoAsset(
      form.schoolId,
      student.id,
      meta,
    );

    return {
      formId: form.id,
      studentId: student.id,
      studentName: `${student.user.firstName} ${student.user.lastName}`.trim(),
      rollNumber: student.rollNumber,
      className: `${student.class?.name || 'N/A'}${student.section?.name ? ` - ${student.section.name}` : ''}`,
      parentName,
      bloodGroup: form.bloodGroup || meta?.bloodGroup,
      schoolName: student.school?.name || 'School ERP Institution',
      schoolCode: student.school?.code || 'ERP',
      schoolAddress: student.school?.address || '',
      examName: exam.name,
      examType: exam.type,
      examDateLabel,
      timeSlot: form.timeSlot || DEFAULT_TIME_SLOT,
      roomNumber: roomLabel,
      seatNumber: seatLabel,
      subjects: (form.subjects || []).map((subj) => ({
        subject: subj,
        date: examDateLabel,
        timeSlot: form.timeSlot || DEFAULT_TIME_SLOT,
        roomNumber: `${roomLabel} (${seatLabel})`,
        maxMarks: exam.totalMarks,
      })),
      verifyUrl: this.buildVerifyUrl(token),
      photoPath: photoAsset.photoPath,
      photoBuffer: photoAsset.photoBuffer,
    };
  }

  /**
   * Rule 1 (Single Admit Card Download): Synchronous instant PDF stream with Dynamic QR.
   */
  async generateSingleAdmitCardPdf(
    formId: string,
    requester: AuthUserContext,
  ): Promise<{ buffer: Buffer; fileName: string }> {
    const schoolId = await this.resolveSchoolId(requester);
    const forms = await this.listFormsForSchool(schoolId);
    const form = forms.find((f) => f.id === formId);
    if (!form) {
      throw new NotFoundException('Exam form not found');
    }

    await this.assertStudentAccess(form.studentId, requester);

    if (
      form.status !== 'APPROVED' &&
      requester.role !== Role.SCHOOL_ADMIN &&
      requester.role !== Role.SUPER_ADMIN
    ) {
      throw new ForbiddenException(
        'Admit card is unlocked only after Admin approval',
      );
    }

    const data = await this.buildAdmitCardPdfData(form);
    const buffer = await renderAdmitCardsPdfBuffer([data]);
    const fileName = `admit-card-${sanitizeSegment(data.rollNumber)}.pdf`;

    if (this.r2Storage?.isEnabled()) {
      const r2Key =
        form.admitCardKey ||
        `schools/${sanitizeSegment(schoolId)}/admit-cards/admit-card-${sanitizeSegment(form.id)}.pdf`;
      await this.r2Storage
        .uploadBuffer(r2Key, buffer, 'application/pdf', {
          cacheControl: 'private, max-age=86400',
          contentDisposition: `inline; filename="${fileName}"`,
          metadata: {
            formId: form.id,
            studentId: form.studentId,
            examId: form.examId,
            schoolId,
          },
        })
        .catch(() => undefined);
    }

    return { buffer, fileName };
  }

  /**
   * Dynamic QR Verification endpoint for Exam Hall Invigilators.
   * Detects fake/tampered tokens via HMAC-SHA256 signature + checks live DB approval.
   */
  async verifyAdmitCardToken(token: string) {
    if (!token) {
      throw new BadRequestException('Verification token is required');
    }

    const claims = this.verifyTokenSignature(token);
    if (!claims) {
      return {
        valid: false,
        reason: 'Invalid or tampered admit card QR signature',
      };
    }

    const forms = await this.listFormsForSchool(claims.sc);
    const form = forms.find(
      (f) => f.id === claims.f && f.studentId === claims.s && f.examId === claims.e,
    );

    if (!form) {
      return {
        valid: false,
        reason: 'Admit card record does not exist in school registry',
      };
    }

    if (form.status !== 'APPROVED') {
      return {
        valid: false,
        reason: `Admit card is currently ${form.status} and invalid for exam entry`,
      };
    }

    const [student, exam, metaMap] = await Promise.all([
      this.prisma.student.findUnique({
        where: { id: form.studentId },
        include: {
          user: { select: { firstName: true, lastName: true } },
          class: { select: { name: true } },
          section: { select: { name: true } },
          school: { select: { name: true, code: true } },
        },
      }),
      this.prisma.exam.findUnique({ where: { id: form.examId } }),
      this.getStudentCardMetaMap(form.schoolId),
    ]);

    if (!student || !exam) {
      return {
        valid: false,
        reason: 'Linked student or examination record missing',
      };
    }

    const meta = metaMap.get(student.id);
    const photoUrl = await this.resolveStudentPhotoUrl(
      form.schoolId,
      student.id,
      meta,
      form,
    );

    return {
      valid: true,
      verifiedAt: new Date().toISOString(),
      admitRef: `ADM-${form.id.slice(0, 8).toUpperCase()}`,
      student: {
        id: student.id,
        name: `${student.user.firstName} ${student.user.lastName}`.trim(),
        rollNumber: student.rollNumber,
        className: `${student.class?.name || ''}${student.section?.name ? ` - ${student.section.name}` : ''}`,
        photoUrl,
        bloodGroup: form.bloodGroup || meta?.bloodGroup || 'N/A',
      },
      exam: {
        id: exam.id,
        name: exam.name,
        type: exam.type,
        date: exam.date,
        timeSlot: form.timeSlot,
        roomNumber: form.roomNumber,
        seatNumber: form.seatNumber,
        subjects: form.subjects,
      },
      school: {
        name: student.school?.name || 'School ERP',
        code: student.school?.code || 'ERP',
      },
    };
  }

  async buildCr80IdCardData(
    studentId: string,
    schoolId: string,
    metaMap?: Map<string, StudentCardMetadata>,
  ): Promise<Cr80IdCardData> {
    const [student, resolvedMetaMap] = await Promise.all([
      this.prisma.student.findUnique({
        where: { id: studentId },
        include: {
          user: { select: { firstName: true, lastName: true, phone: true } },
          class: { select: { name: true } },
          section: { select: { name: true } },
          school: true,
          parents: {
            include: {
              user: { select: { firstName: true, lastName: true, phone: true } },
            },
          },
        },
      }),
      metaMap ? Promise.resolve(metaMap) : this.getStudentCardMetaMap(schoolId),
    ]);

    if (!student || student.schoolId !== schoolId) {
      throw new NotFoundException('Student not found in school');
    }

    const meta = resolvedMetaMap.get(student.id);
    const parent = student.parents?.[0];
    const parentName =
      meta?.parentName ||
      parent?.fatherName ||
      (parent ? `${parent.user.firstName} ${parent.user.lastName}`.trim() : 'Guardian');

    const photoAsset = await this.resolveStudentPhotoAsset(
      schoolId,
      student.id,
      meta,
    );

    return {
      studentId: student.id,
      studentName: `${student.user.firstName} ${student.user.lastName}`.trim(),
      rollNumber: student.rollNumber,
      className: `${student.class?.name || 'N/A'}${student.section?.name ? ` - ${student.section.name}` : ''}`,
      bloodGroup: meta?.bloodGroup || 'O+',
      parentName,
      contactPhone:
        meta?.emergencyPhone ||
        parent?.user.phone ||
        student.user.phone ||
        student.school?.phone ||
        'N/A',
      schoolName: student.school?.name || 'EduCore School ERP',
      schoolCode: student.school?.code || 'ERP',
      schoolAddress: student.school?.address || '',
      academicYear: `${new Date().getFullYear()}-${String(new Date().getFullYear() + 1).slice(-2)}`,
      photoPath: photoAsset.photoPath,
      photoBuffer: photoAsset.photoBuffer,
    };
  }

  /**
   * Rule 1 (Single CR80 ID Card): Exact 85.60 x 53.98 mm PDFKit direct download.
   */
  async generateSingleIdCardPdf(
    studentId: string,
    requester: AuthUserContext,
  ): Promise<{ buffer: Buffer; fileName: string }> {
    const student = await this.assertStudentAccess(studentId, requester);
    const cardData = await this.buildCr80IdCardData(student.id, student.schoolId);
    const buffer = await renderCr80IdCardsPdfBuffer([cardData]);
    const fileName = `id-card-cr80-${sanitizeSegment(student.rollNumber)}.pdf`;

    if (this.r2Storage?.isEnabled()) {
      const r2Key = `schools/${sanitizeSegment(student.schoolId)}/id-cards/id-card-cr80-${sanitizeSegment(student.id)}.pdf`;
      await this.r2Storage
        .uploadBuffer(r2Key, buffer, 'application/pdf', {
          cacheControl: 'private, max-age=86400',
          contentDisposition: `inline; filename="${fileName}"`,
          metadata: { studentId: student.id, schoolId: student.schoolId },
        })
        .catch(() => undefined);
    }

    return { buffer, fileName };
  }

  /**
   * Rule 2 (Bulk Class Admit Cards & ID Cards): Enqueue onto BullMQ pdf-generation queue.
   */
  async enqueueBulkClassDocs(
    type: 'bulk-admit-cards' | 'bulk-id-cards',
    classId: string,
    dto: BulkAdmitCardsDto,
    adminUser: AuthUserContext,
  ) {
    if (adminUser.role !== Role.SCHOOL_ADMIN && adminUser.role !== Role.SUPER_ADMIN) {
      throw new ForbiddenException('Only admins can run bulk generation');
    }
    if (!this.queueService) {
      throw new BadRequestException('Background queue service is not initialized');
    }

    const schoolId = await this.resolveSchoolId(adminUser);
    const isAllClasses = classId.toUpperCase() === 'ALL';
    const cls = isAllClasses
      ? null
      : await this.prisma.class.findUnique({ where: { id: classId } });
    if (!isAllClasses && (!cls || cls.schoolId !== schoolId)) {
      throw new NotFoundException('Class not found in your school');
    }

    const rawSectionId = dto.sectionId?.trim();
    const resolvedSectionId =
      rawSectionId && rawSectionId.toUpperCase() !== 'ALL' ? rawSectionId : undefined;
    let sectionNameSuffix = '';
    if (resolvedSectionId && this.prisma.section?.findUnique) {
      const sec = await this.prisma.section.findUnique({
        where: { id: resolvedSectionId },
      });
      if (!sec || sec.schoolId !== schoolId || (!isAllClasses && sec.classId !== classId)) {
        throw new NotFoundException('Section not found in selected class');
      }
      sectionNameSuffix = ` - Section ${sec.name}`;
    }

    const studentWhere = {
      schoolId,
      ...(isAllClasses ? {} : { classId }),
      ...(resolvedSectionId ? { sectionId: resolvedSectionId } : {}),
    };
    const studentCount = await this.prisma.student.count({
      where: studentWhere,
    });
    if (studentCount === 0) {
      throw new BadRequestException(
        `No students enrolled in ${(cls?.name || 'your school') + sectionNameSuffix} yet.`,
      );
    }

    let resolvedExamId = dto.examId;
    if (type === 'bulk-admit-cards') {
      const exam = dto.examId
        ? await this.prisma.exam.findFirst({
            where: { id: dto.examId, class: { schoolId } },
          })
        : await this.prisma.exam.findFirst({
            where: isAllClasses
              ? { class: { schoolId } }
              : { classId, class: { schoolId } },
            orderBy: { date: 'asc' },
          });
      if (!exam) {
        throw new BadRequestException(
          `No scheduled exam found for ${cls?.name || 'selected scope'}. Please create an exam under Exams first.`,
        );
      }
      resolvedExamId = exam.id;
    }

    const scopeLabel = `${cls?.name || 'All Classes'}${sectionNameSuffix}`;
    const jobName =
      type === 'bulk-admit-cards'
        ? JOB_NAMES.GENERATE_CLASS_ADMIT_CARDS
        : JOB_NAMES.GENERATE_CLASS_ID_CARDS;

    const queued = await this.queueService.enqueue<QueuedBulkExamDocsPayload>(
      QUEUE_NAMES.PDF_GENERATION,
      jobName,
      {
        type,
        classId: isAllClasses ? 'ALL' : classId,
        sectionId: resolvedSectionId,
        examId: resolvedExamId,
        roomNumber: dto.roomNumber,
        autoAssignRooms: dto.autoAssignRooms !== false,
        timeSlot: dto.timeSlot || DEFAULT_TIME_SLOT,
        schoolId,
        requestedByUserId: adminUser.userId,
      },
    );

    return {
      async: true,
      jobId: queued.jobId,
      queue: queued.queue,
      status: queued.status,
      mode: queued.mode,
      message:
        type === 'bulk-admit-cards'
          ? `Generating admit cards for ${scopeLabel} in background. Check Notification Bell when ready.`
          : `Generating CR80 ID cards for ${scopeLabel} in background. Check Notification Bell when ready.`,
    };
  }

  async processBulkJob(
    payload: QueuedBulkExamDocsPayload,
    onProgress: (progress: {
      percentage: number;
      processedRows?: number;
      totalRows?: number;
      stage?: string;
    }) => Promise<void>,
  ) {
    await onProgress({ percentage: 10, stage: 'Loading class student records...' });

    const isAllClasses = payload.classId.toUpperCase() === 'ALL';
    const cls = isAllClasses
      ? null
      : await this.prisma.class.findUnique({
          where: { id: payload.classId },
        });
    if (!isAllClasses && (!cls || cls.schoolId !== payload.schoolId)) {
      throw new NotFoundException('Class not found');
    }
    const scopeName = cls?.name || 'All Classes';

    const students = await this.prisma.student.findMany({
      where: {
        schoolId: payload.schoolId,
        ...(isAllClasses ? {} : { classId: payload.classId }),
        ...(payload.sectionId ? { sectionId: payload.sectionId } : {}),
      },
      orderBy: [{ rollNumber: 'asc' }],
      select: { id: true },
    });

    if (students.length === 0) {
      throw new BadRequestException(`No students found in ${scopeName}`);
    }

    const useR2 = Boolean(this.r2Storage?.isEnabled());
    const safeSchool = sanitizeSegment(payload.schoolId);
    const outDir = useR2
      ? join(tmpdir(), 'school-erp-secure', safeSchool)
      : join(SECURE_UPLOAD_ROOT, safeSchool);
    await fs.promises.mkdir(outDir, { recursive: true });

    let fileName: string;
    let titleLabel: string;

    if (payload.type === 'bulk-id-cards') {
      const metaMap = await this.getStudentCardMetaMap(payload.schoolId);
      const cards: Cr80IdCardData[] = [];
      for (let i = 0; i < students.length; i++) {
        cards.push(
          await this.buildCr80IdCardData(students[i].id, payload.schoolId, metaMap),
        );
        if ((i + 1) % 5 === 0 || i + 1 === students.length) {
          const pct = Math.min(35, 10 + Math.round(((i + 1) / students.length) * 25));
          await onProgress({
            percentage: pct,
            processedRows: i + 1,
            totalRows: students.length,
            stage: `Prepared student record ${i + 1}/${students.length}...`,
          });
        }
      }

      fileName = `class-${sanitizeSegment(scopeName.toLowerCase())}-id-cards-${Date.now()}.pdf`;
      const filePath = join(outDir, fileName);
      await renderCr80IdCardsPdfToFile(cards, filePath, async (idx, total) => {
        const pct = Math.min(95, 35 + Math.round((idx / total) * 60));
        await onProgress({
          percentage: pct,
          processedRows: idx,
          totalRows: total,
          stage: `Generated CR80 ID card ${idx}/${total}`,
        });
        await yieldEventLoop();
      });
      titleLabel = `${scopeName} CR80 ID Cards (${cards.length} cards)`;
    } else {
      const exam = payload.examId
        ? await this.prisma.exam.findUnique({ where: { id: payload.examId } })
        : await this.prisma.exam.findFirst({
            where: isAllClasses
              ? { class: { schoolId: payload.schoolId } }
              : { classId: payload.classId },
            orderBy: { date: 'asc' },
          });

      if (!exam) {
        throw new BadRequestException(
          `No scheduled exam found for ${scopeName}. Create an exam first.`,
        );
      }

      const allForms = await this.listFormsForSchool(payload.schoolId);
      const admitCards: AdmitCardPdfData[] = [];

      for (const s of students) {
        let form = allForms.find(
          (f) => f.studentId === s.id && f.examId === exam.id && f.status === 'APPROVED',
        );

        // If a student didn't have a manual form yet, allow bulk class generation with auto room validation
        if (!form) {
          const { roomNumber, seatNumber } = await this.validateAndAllocateRoom(
            payload.schoolId,
            exam.id,
            exam.date,
            payload.timeSlot || DEFAULT_TIME_SLOT,
            `bulk-${s.id}`,
            payload.roomNumber,
            payload.autoAssignRooms !== false,
          );
          const id = crypto.randomUUID();
          form = {
            id,
            schoolId: payload.schoolId,
            studentId: s.id,
            examId: exam.id,
            submittedByUserId: payload.requestedByUserId,
            subjects: [exam.name],
            examFeeAmount: 0,
            paymentStatus: 'PAID',
            status: 'APPROVED',
            roomNumber,
            seatNumber,
            timeSlot: payload.timeSlot || DEFAULT_TIME_SLOT,
            admitToken: this.signAdmitToken({
              id,
              studentId: s.id,
              examId: exam.id,
              schoolId: payload.schoolId,
            }),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          await this.saveFormRecord(form);
          allForms.push(form);
        }

        admitCards.push(await this.buildAdmitCardPdfData(form, exam));
      }

      fileName = `class-${sanitizeSegment(scopeName.toLowerCase())}-admit-cards-${Date.now()}.pdf`;
      const filePath = join(outDir, fileName);
      await renderAdmitCardsPdfToFile(admitCards, filePath, async (idx, total) => {
        const pct = Math.min(95, 20 + Math.round((idx / total) * 75));
        await onProgress({
          percentage: pct,
          processedRows: idx,
          totalRows: total,
          stage: `Generated admit card ${idx}/${total}`,
        });
        await yieldEventLoop();
      });
      titleLabel = `${scopeName} Admit Cards (${admitCards.length} students)`;
    }

    const filePath = join(outDir, fileName);
    const stat = await fs.promises.stat(filePath);
    const downloadUrl = `/exam-forms/secure-download/${fileName}`;
    let publicUrl = downloadUrl;
    let r2Key: string | undefined;

    if (useR2 && this.r2Storage) {
      try {
        const folder =
          payload.type === 'bulk-id-cards' ? 'id-cards/bulk' : 'admit-cards/bulk';
        const uploaded = await this.r2Storage.uploadFile(
          `schools/${safeSchool}/${folder}/${fileName}`,
          filePath,
          'application/pdf',
          {
            cacheControl: 'private, max-age=86400',
            contentDisposition: `attachment; filename="${fileName}"`,
            metadata: { schoolId: payload.schoolId, type: payload.type },
          },
        );
        r2Key = uploaded.key;
        publicUrl = uploaded.publicUrl || uploaded.url;
      } finally {
        await fs.promises.unlink(filePath).catch(() => undefined);
      }
    }

    if (this.notificationsService && payload.requestedByUserId) {
      await this.notificationsService
        .create({
          userId: payload.requestedByUserId,
          schoolId: payload.schoolId,
          title: `Ready: ${titleLabel}`,
          message: `Your ${students.length} ${payload.type === 'bulk-id-cards' ? 'CR80 ID Cards' : 'Admit Cards'} are ready. Download: ${downloadUrl}`,
          type: 'EXAM',
        })
        .catch(() => undefined);
    }

    await onProgress({
      percentage: 100,
      processedRows: students.length,
      totalRows: students.length,
      stage: 'Ready for download',
    });

    return {
      fileName,
      downloadUrl,
      publicUrl,
      ...(r2Key ? { r2Key } : {}),
      sizeBytes: stat.size,
      title: titleLabel,
    };
  }

  async resolveSecureDownloadPath(
    rawFileName: string,
    schoolId?: string,
    role?: Role,
  ): Promise<string> {
    const safeFile = basename(rawFileName);
    if (!safeFile || safeFile !== rawFileName || !safeFile.endsWith('.pdf')) {
      throw new BadRequestException('Invalid PDF file name');
    }

    if (schoolId) {
      const candidate = join(
        SECURE_UPLOAD_ROOT,
        sanitizeSegment(schoolId),
        safeFile,
      );
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }

    if (role === Role.SUPER_ADMIN && fs.existsSync(SECURE_UPLOAD_ROOT)) {
      const dirs = await fs.promises.readdir(SECURE_UPLOAD_ROOT, {
        withFileTypes: true,
      });
      for (const dir of dirs) {
        if (!dir.isDirectory()) continue;
        const candidate = join(SECURE_UPLOAD_ROOT, dir.name, safeFile);
        if (fs.existsSync(candidate)) return candidate;
      }
    }

    throw new NotFoundException('Secure document file not found');
  }

  async resolveSecureDownload(
    rawFileName: string,
    schoolId?: string,
    role?: Role,
  ): Promise<{ filePath?: string; buffer?: Buffer; fileName: string }> {
    const safeFile = basename(rawFileName);
    if (!safeFile || safeFile !== rawFileName || !safeFile.endsWith('.pdf')) {
      throw new BadRequestException('Invalid PDF file name');
    }

    try {
      const localPath = await this.resolveSecureDownloadPath(
        safeFile,
        schoolId,
        role,
      );
      return { filePath: localPath, fileName: safeFile };
    } catch (err) {
      if (!(err instanceof NotFoundException) || !this.r2Storage?.isEnabled()) {
        throw err;
      }
    }

    const schoolIdsToCheck: string[] = [];
    if (schoolId) {
      schoolIdsToCheck.push(sanitizeSegment(schoolId));
    } else if (role === Role.SUPER_ADMIN) {
      const schools = await this.prisma.school.findMany({
        select: { id: true },
        take: 100,
      });
      schools.forEach((s) => schoolIdsToCheck.push(sanitizeSegment(s.id)));
    }

    const folders = ['admit-cards/bulk', 'id-cards/bulk', 'admit-cards', 'id-cards', 'secure'];
    for (const sSeg of schoolIdsToCheck) {
      for (const folder of folders) {
        const buffer = await this.r2Storage
          .getObjectBuffer(`schools/${sSeg}/${folder}/${safeFile}`)
          .catch(() => null);
        if (buffer) {
          return { buffer, fileName: safeFile };
        }
      }
    }

    throw new NotFoundException('Secure document file not found');
  }
}
