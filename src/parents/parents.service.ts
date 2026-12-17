import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { R2StorageService } from '../common/storage/r2-storage.service';
import { ensureUniqueUserPhone } from '../common/utils/business-validation';
import {
  decryptSensitiveValue,
  encryptSensitiveValue,
  maskSensitiveValue,
} from '../common/utils/encryption.util';
import {
  assertStrongPassword,
  recordPasswordHistory,
} from '../common/utils/password-policy';
import { CreateParentDto } from './dto/create-parent.dto';
import { UpdateParentDto } from './dto/update-parent.dto';
import { MapStudentsDto } from './dto/map-students.dto';
import { ListParentsDto } from './dto/list-parents.dto';
import { PaginatedResult, PaginationDto, normalizePagination } from '../common/utils/pagination.dto';
import * as bcrypt from 'bcrypt';
import { Role, AttendanceStatus, FeeStatus } from '@prisma/client';
import {
  buildStudentPhotoR2Keys,
  resolveStudentPhotoPath,
} from '../common/utils/image-processor';
import { loadHomeworkAttachmentsMap } from '../common/utils/homework-attachments.util';

@Injectable()
export class ParentsService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly r2Storage?: R2StorageService,
  ) {}

  /**
   * Create parent profile
   * Only SCHOOL_ADMIN can create parents
   */
  async create(
    createParentDto: CreateParentDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (currentUser.role !== Role.SCHOOL_ADMIN) {
      throw new ForbiddenException('Only SCHOOL_ADMIN can create parents');
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException(
        'School admin must be associated with a school',
      );
    }

    const {
      email,
      password,
      firstName,
      lastName,
      phone,
      studentIds,
      aadharNumber,
      bankAccountNumber,
      bankIfsc,
      bankAccountHolder,
    } = createParentDto;

    assertStrongPassword(password);

    // Check if user with email already exists
    const existingUser = await this.prisma.user.findUnique({
      where: { email },
    });

    if (existingUser) {
      throw new ConflictException('User with this email already exists');
    }

    await ensureUniqueUserPhone(this.prisma, phone, undefined, 'Parent');

    // Validate students if provided
    if (studentIds && studentIds.length > 0) {
      const students = await this.prisma.student.findMany({
        where: {
          id: { in: studentIds },
        },
      });

      if (students.length !== studentIds.length) {
        throw new NotFoundException('One or more students not found');
      }

      // Verify all students belong to the school
      const invalidStudents = students.filter(
        (s) => s.schoolId !== currentUser.schoolId,
      );

      if (invalidStudents.length > 0) {
        throw new ForbiddenException(
          'All students must belong to the same school',
        );
      }
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Use transaction to create user and parent atomically
    const createdParent = await this.prisma.$transaction(async (tx) => {
      // Create user
      const user = await tx.user.create({
        data: {
          email,
          password: hashedPassword,
          firstName,
          lastName,
          phone,
          role: Role.PARENT,
          schoolId: currentUser.schoolId,
        },
      });

      // Create parent profile
      const parent = await tx.parent.create({
        data: {
          userId: user.id,
          schoolId: currentUser.schoolId,
          ...(studentIds &&
            studentIds.length > 0 && {
              students: {
                connect: studentIds.map((id) => ({ id })),
              },
            }),
        },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              firstName: true,
              lastName: true,
              phone: true,
              isActive: true,
            },
          },
          students: {
            include: {
              user: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true,
                },
              },
              class: {
                select: {
                  id: true,
                  name: true,
                },
              },
              section: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          },
        },
      });

      return { parent, userId: user.id };
    });

    await recordPasswordHistory(this.prisma, createdParent.userId, hashedPassword);

    if (aadharNumber || bankAccountNumber || bankIfsc || bankAccountHolder) {
      await this.saveEncryptedSensitiveDetails(createdParent.parent.id, {
        aadharNumber,
        bankAccountNumber,
        bankIfsc,
        bankAccountHolder,
      });
    }

    return createdParent.parent;
  }

  private sensitiveKey(parentId: string): string {
    return `INTERNAL_PARENT_KYC:${parentId}`;
  }

  /**
   * Stores parent Aadhar and bank account details encrypted at rest using AES-256-GCM.
   */
  async saveEncryptedSensitiveDetails(
    parentId: string,
    payload: {
      aadharNumber?: string;
      bankAccountNumber?: string;
      bankIfsc?: string;
      bankAccountHolder?: string;
    },
  ) {
    const encryptedBlob = {
      aadharNumber: payload.aadharNumber
        ? encryptSensitiveValue(payload.aadharNumber)
        : undefined,
      bankAccountNumber: payload.bankAccountNumber
        ? encryptSensitiveValue(payload.bankAccountNumber)
        : undefined,
      bankIfsc: payload.bankIfsc
        ? encryptSensitiveValue(payload.bankIfsc.toUpperCase())
        : undefined,
      bankAccountHolder: payload.bankAccountHolder
        ? encryptSensitiveValue(payload.bankAccountHolder)
        : undefined,
      updatedAt: new Date().toISOString(),
    };

    const existing = await this.prisma.systemLog.findFirst({
      where: { level: this.sensitiveKey(parentId) },
      orderBy: { createdAt: 'desc' },
    });

    const serialized = JSON.stringify(encryptedBlob);
    if (existing) {
      await this.prisma.systemLog.update({
        where: { id: existing.id },
        data: { message: serialized },
      });
    } else {
      await this.prisma.systemLog.create({
        data: {
          level: this.sensitiveKey(parentId),
          message: serialized,
        },
      });
    }
  }

  async getSensitiveDetails(
    parentId: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
    includeDecrypted = false,
  ) {
    const parent = await this.prisma.parent.findUnique({
      where: { id: parentId },
      select: { id: true, userId: true, schoolId: true },
    });

    if (!parent) {
      throw new NotFoundException(`Parent with ID ${parentId} not found`);
    }

    if (currentUser.role === Role.SCHOOL_ADMIN) {
      if (!currentUser.schoolId || parent.schoolId !== currentUser.schoolId) {
        throw new ForbiddenException('Access denied.');
      }
    } else if (currentUser.role === Role.PARENT) {
      if (parent.userId !== currentUser.userId) {
        throw new ForbiddenException('Access denied.');
      }
    } else {
      throw new ForbiddenException('Insufficient permissions.');
    }

    const row = await this.prisma.systemLog.findFirst({
      where: { level: this.sensitiveKey(parentId) },
      orderBy: { createdAt: 'desc' },
      select: { message: true, createdAt: true },
    });

    if (!row) {
      return {
        parentId,
        aadharMasked: null,
        bankAccountMasked: null,
        bankIfscMasked: null,
        bankAccountHolder: null,
        encryptedAtRest: true,
      };
    }

    const parsed = JSON.parse(row.message);
    const aadhar = decryptSensitiveValue(parsed.aadharNumber);
    const bankAccount = decryptSensitiveValue(parsed.bankAccountNumber);
    const ifsc = decryptSensitiveValue(parsed.bankIfsc);
    const holder = decryptSensitiveValue(parsed.bankAccountHolder);

    return {
      parentId,
      aadharMasked: maskSensitiveValue(aadhar, 4),
      bankAccountMasked: maskSensitiveValue(bankAccount, 4),
      bankIfscMasked: maskSensitiveValue(ifsc, 4),
      bankAccountHolder: holder,
      ...(includeDecrypted
        ? {
            aadharNumber: aadhar,
            bankAccountNumber: bankAccount,
            bankIfsc: ifsc,
          }
        : {}),
      encryptedAtRest: true,
      updatedAt: parsed.updatedAt || row.createdAt,
    };
  }

  /**
   * List parents with students
   * Only SCHOOL_ADMIN can list parents
   */
  async findAll(
    listParentsDto: ListParentsDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ): Promise<PaginatedResult<any>> {
    if (currentUser.role !== Role.SCHOOL_ADMIN) {
      throw new ForbiddenException('Only SCHOOL_ADMIN can list parents');
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException(
        'School admin must be associated with a school',
      );
    }

    const { page, limit, skip } = normalizePagination(listParentsDto, 10);

    const where = {
      schoolId: currentUser.schoolId,
    };

    const [data, total] = await Promise.all([
      this.prisma.parent.findMany({
        where,
        skip,
        take: limit,
        include: {
          user: {
            select: {
              id: true,
              email: true,
              firstName: true,
              lastName: true,
              phone: true,
              isActive: true,
            },
          },
          students: {
            include: {
              user: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true,
                },
              },
              class: {
                select: {
                  id: true,
                  name: true,
                },
              },
              section: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          },
          _count: {
            select: {
              students: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.parent.count({ where }),
    ]);

    return {
      data,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get parent by ID
   * - SCHOOL_ADMIN can view any parent from their school
   * - PARENT can only view their own profile with linked students
   */
  async findOne(
    id: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    const parent = await this.prisma.parent.findUnique({
      where: { id },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            phone: true,
            isActive: true,
          },
        },
        students: {
          include: {
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
              },
            },
            class: {
              select: {
                id: true,
                name: true,
              },
            },
            section: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
        school: {
          select: {
            id: true,
            name: true,
            code: true,
          },
        },
        _count: {
          select: {
            students: true,
          },
        },
      },
    });

    if (!parent) {
      throw new NotFoundException(`Parent with ID ${id} not found`);
    }

    // RBAC checks
    if (currentUser.role === Role.SCHOOL_ADMIN) {
      if (!currentUser.schoolId || parent.schoolId !== currentUser.schoolId) {
        throw new ForbiddenException(
          'Access denied. You can only access parents from your school',
        );
      }
    } else if (currentUser.role === Role.PARENT) {
      // PARENT can only view their own profile
      if (parent.userId !== currentUser.userId) {
        throw new ForbiddenException(
          'Access denied. You can only view your own profile',
        );
      }
    } else {
      throw new ForbiddenException(
        'Only SCHOOL_ADMIN and PARENT can view parent profiles',
      );
    }

    const kycMasked = await this.getSensitiveDetails(parent.id, currentUser, false).catch(
      () => null,
    );

    return {
      ...parent,
      kycMasked,
    };
  }

  /**
   * Get linked students for parent
   * PARENT can view their linked students
   */
  async getLinkedStudents(
    currentUser: {
      userId: string;
      role: Role;
      schoolId?: string;
    },
    paginationDto?: PaginationDto,
  ) {
    if (currentUser.role !== Role.PARENT) {
      throw new ForbiddenException('Only PARENT can view linked students');
    }

    const parent = await this.prisma.parent.findFirst({
      where: {
        userId: currentUser.userId,
      },
      select: {
        id: true,
        userId: true,
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    });

    if (!parent) {
      throw new NotFoundException('Parent profile not found');
    }

    const { page, limit, skip } = normalizePagination(paginationDto, 50);
    const where = {
      parents: { some: { id: parent.id } },
    };

    const [students, total] = await Promise.all([
      this.prisma.student.findMany({
        where,
        skip,
        take: limit,
        select: {
          id: true,
          rollNumber: true,
          gender: true,
          dob: true,
          classId: true,
          sectionId: true,
          user: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true,
            },
          },
          class: {
            select: {
              id: true,
              name: true,
            },
          },
          section: {
            select: {
              id: true,
              name: true,
            },
          },
        },
        orderBy: { rollNumber: 'asc' },
      }),
      this.prisma.student.count({ where }),
    ]);

    return {
      parent: {
        id: parent.id,
        user: {
          id: parent.userId,
          firstName: parent.user.firstName,
          lastName: parent.user.lastName,
        },
      },
      students,
      data: students,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Comprehensive all-over student profile for an authenticated PARENT (or ADMIN).
   * Strictly enforces parent-child linkage and tenant isolation.
   */
  async getLinkedStudentFullProfile(
    studentId: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (
      currentUser.role !== Role.PARENT &&
      currentUser.role !== Role.SCHOOL_ADMIN &&
      currentUser.role !== Role.SUPER_ADMIN
    ) {
      throw new ForbiddenException(
        'Insufficient permissions to view complete student profile',
      );
    }

    const student = await this.prisma.student.findUnique({
      where: { id: studentId },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            phone: true,
            isActive: true,
          },
        },
        class: { select: { id: true, name: true } },
        section: { select: { id: true, name: true } },
        school: {
          select: {
            id: true,
            name: true,
            code: true,
            address: true,
            phone: true,
            email: true,
          },
        },
        parents: {
          select: {
            id: true,
            userId: true,
            fatherName: true,
            motherName: true,
            address: true,
            secondaryPhone: true,
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
                phone: true,
              },
            },
          },
        },
      },
    });

    if (!student) {
      throw new NotFoundException('Student not found');
    }

    if (currentUser.role === Role.PARENT) {
      const isLinked = student.parents.some((p) => p.userId === currentUser.userId);
      if (!isLinked) {
        throw new ForbiddenException(
          'Access denied. You can only view profiles for your linked children.',
        );
      }
    } else if (
      currentUser.role === Role.SCHOOL_ADMIN &&
      currentUser.schoolId &&
      student.schoolId !== currentUser.schoolId
    ) {
      throw new ForbiddenException(
        'Access denied to student outside your school',
      );
    }

    const [
      attendanceGroups,
      recentAttendance,
      examResultsRaw,
      feesRaw,
      documentsRaw,
      timetableRaw,
      homeworkRaw,
      subjectsRaw,
      cardMetaLogs,
      examFormLogs,
      vehicles,
    ] = await Promise.all([
      this.prisma.attendance.groupBy({
        by: ['status'],
        where: { studentId },
        _count: { _all: true },
      }),
      this.prisma.attendance.findMany({
        where: { studentId },
        orderBy: { date: 'desc' },
        take: 15,
        select: { id: true, date: true, status: true },
      }),
      this.prisma.examResult.findMany({
        where: { studentId },
        include: {
          exam: {
            select: {
              id: true,
              name: true,
              type: true,
              date: true,
              totalMarks: true,
              passingMarks: true,
            },
          },
        },
        orderBy: { exam: { date: 'desc' } },
      }),
      this.prisma.fee.findMany({
        where: { studentId },
        orderBy: { dueDate: 'desc' },
      }),
      this.prisma.document.findMany({
        where: { studentId },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          fileName: true,
          fileType: true,
          s3Key: true,
          s3Url: true,
          fileSize: true,
          documentType: true,
          description: true,
          createdAt: true,
        },
      }),
      this.prisma.timetable.findMany({
        where: { classId: student.classId },
        include: {
          subject: { select: { id: true, name: true, code: true } },
          teacher: {
            select: {
              id: true,
              user: { select: { firstName: true, lastName: true } },
            },
          },
        },
        orderBy: [{ day: 'asc' }, { startTime: 'asc' }],
      }),
      this.prisma.homework.findMany({
        where: { classId: student.classId },
        include: {
          subject: { select: { id: true, name: true } },
          teacher: {
            select: {
              user: { select: { firstName: true, lastName: true } },
            },
          },
        },
        orderBy: { dueDate: 'desc' },
        take: 10,
      }),
      this.prisma.subject.findMany({
        where: { schoolId: student.schoolId },
        include: {
          teacher: {
            select: {
              user: { select: { firstName: true, lastName: true } },
            },
          },
        },
        orderBy: { name: 'asc' },
      }),
      this.prisma.systemLog.findMany({
        where: {
          level: 'STUDENT_CARD_META',
          message: {
            startsWith: `[STUDENT_CARD_META|${student.schoolId}|${studentId}]|`,
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 1,
      }),
      this.prisma.systemLog.findMany({
        where: {
          level: 'EXAM_FORM',
          message: { startsWith: `[EXAM_FORM|${student.schoolId}|` },
        },
        orderBy: { createdAt: 'desc' },
        take: 250,
      }),
      this.prisma.vehicle.findMany({
        where: { schoolId: student.schoolId },
        select: {
          id: true,
          number: true,
          driver: true,
          model: true,
          phone: true,
          capacity: true,
        },
        orderBy: { number: 'asc' },
      }),
    ]);

    let present = 0;
    let absent = 0;
    let late = 0;
    let excused = 0;
    for (const grp of attendanceGroups) {
      const cnt = grp._count._all;
      if (grp.status === AttendanceStatus.PRESENT) present = cnt;
      else if (grp.status === AttendanceStatus.ABSENT) absent = cnt;
      else if (grp.status === AttendanceStatus.LATE) late = cnt;
      else excused += cnt;
    }
    const totalAttendance = present + absent + late + excused;
    const attendanceRate =
      totalAttendance > 0 ? Math.round((present / totalAttendance) * 100) : 0;

    const now = new Date();
    now.setHours(0, 0, 0, 0);
    let totalBilled = 0;
    let totalPaid = 0;
    let pendingAmount = 0;
    let overdueCount = 0;
    const fees = feesRaw.map((f) => {
      const isOverdue =
        f.status !== FeeStatus.PAID && new Date(f.dueDate) < now;
      const effectiveStatus =
        f.status === FeeStatus.PAID
          ? FeeStatus.PAID
          : isOverdue
          ? FeeStatus.OVERDUE
          : f.status;
      totalBilled += f.amount;
      if (effectiveStatus === FeeStatus.PAID) {
        totalPaid += f.amount;
      } else {
        pendingAmount += f.amount;
        if (effectiveStatus === FeeStatus.OVERDUE) overdueCount += 1;
      }
      return {
        id: f.id,
        amount: f.amount,
        status: effectiveStatus,
        dueDate: f.dueDate,
        createdAt: f.createdAt,
      };
    });

    const examResults = examResultsRaw.map((res) => {
      const pct =
        res.exam.totalMarks > 0
          ? Math.round((res.marks / res.exam.totalMarks) * 100)
          : 0;
      return {
        id: res.id,
        examId: res.examId,
        examName: res.exam.name,
        examType: res.exam.type,
        date: res.exam.date,
        marks: res.marks,
        totalMarks: res.exam.totalMarks,
        passingMarks: res.exam.passingMarks,
        percentage: pct,
        isPassed: res.marks >= res.exam.passingMarks,
      };
    });
    const examAverage =
      examResults.length > 0
        ? Math.round(
            examResults.reduce((sum, e) => sum + e.percentage, 0) /
              examResults.length,
          )
        : 0;

    let cardMeta: any = null;
    if (cardMetaLogs.length > 0) {
      const m = cardMetaLogs[0].message.match(
        /^\[STUDENT_CARD_META\|[^|]+\|[^|]+\]\|([\s\S]+)$/,
      );
      if (m) {
        try {
          cardMeta = JSON.parse(m[1]);
        } catch {
          cardMeta = null;
        }
      }
    }
    const localPhotoExists = resolveStudentPhotoPath(student.schoolId, student.id);
    let photoUrl: string | null =
      cardMeta?.photoUrl ||
      (localPhotoExists
        ? `/uploads/photos/${student.schoolId.replace(/[^a-zA-Z0-9_-]/g, '')}/${student.id.replace(/[^a-zA-Z0-9_-]/g, '')}.png`
        : null);

    if (this.r2Storage?.isEnabled()) {
      const candidateKey =
        cardMeta?.photoKey ||
        buildStudentPhotoR2Keys(student.schoolId, student.id).photoKey;
      const hasR2Photo =
        Boolean(cardMeta?.photoKey) ||
        (await this.r2Storage.exists(candidateKey).catch(() => false));
      if (hasR2Photo) {
        photoUrl =
          (await this.r2Storage.resolveAccessibleUrl(candidateKey, {
            inline: true,
            contentType: 'image/png',
          })) || photoUrl;
      }
    }

    const documents = await Promise.all(
      (documentsRaw || []).map(async (doc: any) => {
        if (
          this.r2Storage?.isEnabled() &&
          doc.s3Key &&
          this.r2Storage.isStructuredObjectKey(doc.s3Key)
        ) {
          const resolvedUrl =
            (await this.r2Storage.resolveAccessibleUrl(doc.s3Key, {
              inline: true,
              contentType: doc.fileType,
            })) || doc.s3Url;
          return { ...doc, s3Url: resolvedUrl };
        }
        return doc;
      }),
    );

    const examFormMap = new Map<string, any>();
    for (const log of examFormLogs) {
      const match = log.message.match(/^\[EXAM_FORM\|([^|]+)\|([^|]+)\]\|([\s\S]+)$/);
      if (!match) continue;
      try {
        const parsed = JSON.parse(match[3]);
        if (parsed.studentId === studentId && !examFormMap.has(parsed.id)) {
          examFormMap.set(parsed.id, parsed);
        }
      } catch {
        // Ignore malformed exam form log
      }
    }

    const timetable = timetableRaw.map((slot) => ({
      id: slot.id,
      day: slot.day,
      startTime: slot.startTime,
      endTime: slot.endTime,
      room: slot.room || 'Classroom',
      subjectName: slot.subject?.name || 'Subject',
      subjectCode: slot.subject?.code || '',
      teacherName: slot.teacher?.user
        ? `${slot.teacher.user.firstName} ${slot.teacher.user.lastName}`.trim()
        : 'Assigned Faculty',
    }));

    const homeworkAttMap = await loadHomeworkAttachmentsMap(
      this.prisma,
      homeworkRaw.map((hw) => hw.id),
      this.r2Storage,
    );

    const homework = homeworkRaw.map((hw) => {
      const attachments = homeworkAttMap.get(hw.id) || [];
      return {
        id: hw.id,
        title: hw.title,
        description: hw.description,
        dueDate: hw.dueDate,
        createdAt: hw.createdAt,
        subjectName: hw.subject?.name || 'General',
        teacherName: hw.teacher?.user
          ? `${hw.teacher.user.firstName} ${hw.teacher.user.lastName}`.trim()
          : 'Teacher',
        attachments,
        attachmentUrl: attachments[0]?.url || null,
      };
    });

    const subjects = subjectsRaw.map((sub) => ({
      id: sub.id,
      name: sub.name,
      code: sub.code,
      teacherName: sub.teacher?.user
        ? `${sub.teacher.user.firstName} ${sub.teacher.user.lastName}`.trim()
        : null,
    }));

    return {
      student: {
        id: student.id,
        rollNumber: student.rollNumber,
        firstName: student.user.firstName,
        lastName: student.user.lastName,
        fullName: `${student.user.firstName} ${student.user.lastName}`.trim(),
        email: student.user.email,
        phone: student.user.phone,
        isActive: student.user.isActive,
        gender: student.gender,
        dob: student.dob,
        admissionDate: student.createdAt,
        classId: student.classId,
        className: student.class?.name || 'N/A',
        sectionId: student.sectionId,
        sectionName: student.section?.name || null,
        photoUrl,
        bloodGroup: cardMeta?.bloodGroup || 'O+',
        emergencyPhone:
          cardMeta?.emergencyPhone ||
          student.parents[0]?.user?.phone ||
          student.user.phone ||
          null,
      },
      school: student.school,
      parents: student.parents.map((p) => ({
        id: p.id,
        firstName: p.user?.firstName || '',
        lastName: p.user?.lastName || '',
        fullName: `${p.user?.firstName || ''} ${p.user?.lastName || ''}`.trim(),
        email: p.user?.email || '',
        phone: p.user?.phone || '',
        fatherName: p.fatherName || null,
        motherName: p.motherName || null,
        address: p.address || null,
        secondaryPhone: p.secondaryPhone || null,
      })),
      attendance: {
        summary: {
          totalRecords: totalAttendance,
          present,
          absent,
          late,
          excused,
          attendanceRate,
        },
        recent: recentAttendance,
      },
      academics: {
        examAverage,
        totalExams: examResults.length,
        passedExams: examResults.filter((e) => e.isPassed).length,
        examResults,
        subjects,
        timetable,
        homework,
      },
      examForms: Array.from(examFormMap.values()),
      fees: {
        summary: {
          totalBilled,
          totalPaid,
          pendingAmount,
          overdueCount,
        },
        records: fees,
      },
      documents,
      transportFleet: vehicles,
    };
  }

  /**
   * Map students to parent
   * Only SCHOOL_ADMIN can map students
   */
  async mapStudents(
    id: string,
    mapStudentsDto: MapStudentsDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (currentUser.role !== Role.SCHOOL_ADMIN) {
      throw new ForbiddenException(
        'Only SCHOOL_ADMIN can map students to parents',
      );
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException(
        'School admin must be associated with a school',
      );
    }

    const parent = await this.prisma.parent.findUnique({
      where: { id },
    });

    if (!parent) {
      throw new NotFoundException(`Parent with ID ${id} not found`);
    }

    // Verify the parent belongs to the school admin's school
    if (parent.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only map students to parents from your school',
      );
    }

    const { studentIds } = mapStudentsDto;

    // Validate students
    const students = await this.prisma.student.findMany({
      where: {
        id: { in: studentIds },
      },
    });

    if (students.length !== studentIds.length) {
      throw new NotFoundException('One or more students not found');
    }

    // Verify all students belong to the school
    const invalidStudents = students.filter(
      (s) => s.schoolId !== currentUser.schoolId,
    );

    if (invalidStudents.length > 0) {
      throw new ForbiddenException(
        'All students must belong to the same school',
      );
    }

    // Map students to parent (replace existing mappings)
    const updatedParent = await this.prisma.parent.update({
      where: { id },
      data: {
        students: {
          set: studentIds.map((studentId) => ({ id: studentId })),
        },
      },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            phone: true,
            isActive: true,
          },
        },
        students: {
          include: {
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
              },
            },
            class: {
              select: {
                id: true,
                name: true,
              },
            },
            section: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
      },
    });

    return updatedParent;
  }

  /**
   * Update parent
   * Only SCHOOL_ADMIN can update parents
   */
  async update(
    id: string,
    updateParentDto: UpdateParentDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (currentUser.role !== Role.SCHOOL_ADMIN) {
      throw new ForbiddenException('Only SCHOOL_ADMIN can update parents');
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException(
        'School admin must be associated with a school',
      );
    }

    const parent = await this.prisma.parent.findUnique({
      where: { id },
    });

    if (!parent) {
      throw new NotFoundException(`Parent with ID ${id} not found`);
    }

    // Verify the parent belongs to the school admin's school
    if (parent.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only update parents from your school',
      );
    }

    if (updateParentDto.phone) {
      await ensureUniqueUserPhone(
        this.prisma,
        updateParentDto.phone,
        parent.userId,
        'Parent',
      );
    }

    // Update user info if provided
    if (
      updateParentDto.firstName ||
      updateParentDto.lastName ||
      updateParentDto.phone
    ) {
      await this.prisma.user.update({
        where: { id: parent.userId },
        data: {
          ...(updateParentDto.firstName && {
            firstName: updateParentDto.firstName,
          }),
          ...(updateParentDto.lastName && {
            lastName: updateParentDto.lastName,
          }),
          ...(updateParentDto.phone !== undefined && {
            phone: updateParentDto.phone,
          }),
        },
      });
    }

    const updatedParent = await this.prisma.parent.findUnique({
      where: { id },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            phone: true,
            isActive: true,
          },
        },
        students: {
          include: {
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
              },
            },
            class: {
              select: {
                id: true,
                name: true,
              },
            },
            section: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
      },
    });

    return updatedParent;
  }

  /**
   * Delete parent
   * Only SCHOOL_ADMIN can delete parents
   */
  async remove(
    id: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (currentUser.role !== Role.SCHOOL_ADMIN) {
      throw new ForbiddenException('Only SCHOOL_ADMIN can delete parents');
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException(
        'School admin must be associated with a school',
      );
    }

    const parent = await this.prisma.parent.findUnique({
      where: { id },
    });

    if (!parent) {
      throw new NotFoundException(`Parent with ID ${id} not found`);
    }

    // Verify the parent belongs to the school admin's school
    if (parent.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only delete parents from your school',
      );
    }

    // Use transaction to delete parent and user
    return await this.prisma.$transaction(async (tx) => {
      // Delete parent (this will disconnect from students automatically)
      await tx.parent.delete({
        where: { id },
      });

      // Delete user
      await tx.user.delete({
        where: { id: parent.userId },
      });

      return {
        message: `Parent has been deleted successfully`,
      };
    });
  }
}
