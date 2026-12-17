import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateHomeworkDto } from './dto/create-homework.dto';
import { UpdateHomeworkDto } from './dto/update-homework.dto';
import { ListHomeworkDto } from './dto/list-homework.dto';
import { PaginatedResult, PaginationDto, normalizePagination } from '../common/utils/pagination.dto';
import { R2StorageService } from '../common/storage/r2-storage.service';
import { validateUploadedFile } from '../common/utils/file-validation';
import {
  getUploadsRoot,
  isImageFile,
  processImageToWebP,
} from '../common/utils/image-processor';
import {
  HomeworkAttachmentRecord,
  deleteHomeworkAttachmentStorage,
  enrichHomeworksWithAttachments,
  loadRawHomeworkAttachmentsMap,
  resolveHomeworkAttachmentView,
  resolveLocalUploadAbsolutePath,
  saveHomeworkAttachmentsRecord,
} from '../common/utils/homework-attachments.util';
import { Role } from '@prisma/client';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

function sanitizeSegment(value: string): string {
  return String(value || 'default').replace(/[^a-zA-Z0-9_-]/g, '');
}

@Injectable()
export class HomeworkService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly r2Storage?: R2StorageService,
  ) {}

  private async attachHomeworkFiles<T extends { id: string }>(items: T[]) {
    return enrichHomeworksWithAttachments(this.prisma, items, this.r2Storage);
  }

  private async verifyManageableHomework(
    homeworkId: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    const isTeacher = currentUser.role === Role.TEACHER;
    const isAdmin =
      currentUser.role === Role.SCHOOL_ADMIN ||
      currentUser.role === Role.SUPER_ADMIN;

    if (!isTeacher && !isAdmin) {
      throw new ForbiddenException('Only TEACHER or ADMIN can manage homework');
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException('User must be associated with a school');
    }

    let teacherId: string | null = null;
    if (isTeacher) {
      const teacher = await this.prisma.teacher.findFirst({
        where: { userId: currentUser.userId },
      });
      if (!teacher) {
        throw new NotFoundException('Teacher profile not found');
      }
      teacherId = teacher.id;
    }

    const homework = await this.prisma.homework.findUnique({
      where: { id: homeworkId },
      include: { class: { select: { id: true, schoolId: true } } },
    });

    if (!homework) {
      throw new NotFoundException(`Homework with ID ${homeworkId} not found`);
    }

    if (homework.class.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException(
        'Access denied. Homework belongs to another school',
      );
    }

    if (isTeacher && homework.teacherId !== teacherId) {
      throw new ForbiddenException(
        'Access denied. You can only modify homework you assigned',
      );
    }

    return homework;
  }

  /**
   * Teacher assigns homework
   * Only TEACHER can create homework
   */
  async create(
    createHomeworkDto: CreateHomeworkDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    const isTeacher = currentUser.role === Role.TEACHER;
    const isAdmin =
      currentUser.role === Role.SCHOOL_ADMIN ||
      currentUser.role === Role.SUPER_ADMIN;

    if (!isTeacher && !isAdmin) {
      throw new ForbiddenException(
        'Only TEACHER or SCHOOL_ADMIN can create homework',
      );
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException('User must be associated with a school');
    }

    let teacherId: string | null = null;

    if (isTeacher) {
      // Verify teacher exists
      const teacher = await this.prisma.teacher.findFirst({
        where: {
          userId: currentUser.userId,
        },
      });

      if (!teacher) {
        throw new NotFoundException('Teacher profile not found');
      }
      teacherId = teacher.id;
    }

    const { title, description, classId, subjectId, dueDate } =
      createHomeworkDto;

    // Verify class exists and belongs to school
    const classEntity = await this.prisma.class.findUnique({
      where: { id: classId },
    });

    if (!classEntity) {
      throw new NotFoundException(`Class with ID ${classId} not found`);
    }

    if (classEntity.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only create homework for classes in your school',
      );
    }

    // Verify subject exists and belongs to school
    const subject = await this.prisma.subject.findUnique({
      where: { id: subjectId },
    });

    if (!subject) {
      throw new NotFoundException(`Subject with ID ${subjectId} not found`);
    }

    if (subject.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException('Subject must belong to the same school');
    }

    // Verify teacher is assigned to the subject (Only for teachers)
    if (isTeacher && subject.teacherId !== teacherId) {
      throw new ForbiddenException(
        'You can only assign homework for subjects assigned to you',
      );
    }

    // If Admin is creating, use the subject's teacher or the first available teacher in the school
    if (!teacherId && isAdmin) {
      teacherId = subject.teacherId;

      if (!teacherId) {
        // Fallback: find any teacher in the school if the subject has no teacher
        const fallbackTeacher = await this.prisma.teacher.findFirst({
          where: { schoolId: currentUser.schoolId },
        });
        if (!fallbackTeacher) {
          throw new BadRequestException(
            'No teachers found in this school to assign homework to',
          );
        }
        teacherId = fallbackTeacher.id;
      }
    }

    // Validate due date is today or in the future
    const dueDateObj = new Date(dueDate);
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    if (dueDateObj < startOfToday) {
      throw new BadRequestException('Due date cannot be in the past');
    }

    // Create homework
    const homework = await this.prisma.homework.create({
      data: {
        title,
        description: description || null,
        classId,
        subjectId,
        teacherId: teacherId!,
        dueDate: dueDateObj,
      },
      include: {
        class: {
          select: {
            id: true,
            name: true,
          },
        },
        subject: {
          select: {
            id: true,
            name: true,
            code: true,
          },
        },
        teacher: {
          include: {
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        },
      },
    });

    return {
      ...homework,
      attachments: [],
      attachmentUrl: null,
    };
  }

  /**
   * Class-wise homework list
   * - TEACHER can view homework they assigned
   * - STUDENT can view homework assigned to their class
   */
  async findAll(
    listHomeworkDto: ListHomeworkDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ): Promise<PaginatedResult<any>> {
    const { classId, subjectId } = listHomeworkDto;
    const { page, limit, skip } = normalizePagination(listHomeworkDto, 20);

    const where: any = {};

    if (currentUser.role === Role.TEACHER) {
      if (!currentUser.schoolId) {
        throw new ForbiddenException(
          'Teacher must be associated with a school',
        );
      }

      // TEACHER can view homework they assigned
      const teacher = await this.prisma.teacher.findFirst({
        where: {
          userId: currentUser.userId,
        },
      });

      if (!teacher) {
        throw new NotFoundException('Teacher profile not found');
      }

      where.teacherId = teacher.id;
    } else if (currentUser.role === Role.STUDENT) {
      // STUDENT can view homework assigned to their class
      const student = await this.prisma.student.findFirst({
        where: {
          userId: currentUser.userId,
        },
      });

      if (!student) {
        throw new NotFoundException('Student profile not found');
      }

      where.classId = student.classId;
    } else if (
      currentUser.role === Role.SCHOOL_ADMIN ||
      currentUser.role === Role.SUPER_ADMIN
    ) {
      if (currentUser.schoolId) {
        where.class = { schoolId: currentUser.schoolId };
      }
    } else {
      throw new ForbiddenException(
        'Access denied to view homework',
      );
    }

    // Additional filters
    if (classId) {
      where.classId = classId;
    }

    if (subjectId) {
      where.subjectId = subjectId;
    }

    const [data, total] = await Promise.all([
      this.prisma.homework.findMany({
        where,
        skip,
        take: limit,
        include: {
          class: {
            select: {
              id: true,
              name: true,
            },
          },
          subject: {
            select: {
              id: true,
              name: true,
              code: true,
            },
          },
          teacher: {
            include: {
              user: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                },
              },
            },
          },
        },
        orderBy: { dueDate: 'asc' },
      }),
      this.prisma.homework.count({ where }),
    ]);

    const enrichedData = await this.attachHomeworkFiles(data);

    return {
      data: enrichedData,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get homework by class
   * STUDENT can view homework for their class
   */
  async findByClass(
    classId: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
    paginationDto?: PaginationDto,
  ) {
    if (currentUser.role === Role.STUDENT) {
      const student = await this.prisma.student.findFirst({
        where: {
          userId: currentUser.userId,
        },
        select: { classId: true },
      });

      if (!student) {
        throw new NotFoundException('Student profile not found');
      }

      if (student.classId !== classId) {
        throw new ForbiddenException(
          'Access denied. You can only view homework for your class',
        );
      }
    } else if (
      currentUser.role === Role.TEACHER ||
      currentUser.role === Role.SCHOOL_ADMIN ||
      currentUser.role === Role.SUPER_ADMIN
    ) {
      if (currentUser.schoolId) {
        const classEntity = await this.prisma.class.findUnique({
          where: { id: classId },
          select: { id: true, schoolId: true },
        });

        if (!classEntity) {
          throw new NotFoundException(`Class with ID ${classId} not found`);
        }

        if (classEntity.schoolId !== currentUser.schoolId) {
          throw new ForbiddenException(
            'Access denied. You can only view homework for classes in your school',
          );
        }
      }
    } else {
      throw new ForbiddenException(
        'Only TEACHER and STUDENT can view homework',
      );
    }

    const { page, limit, skip } = normalizePagination(paginationDto, 20);
    const where = { classId };

    const [homeworks, total] = await Promise.all([
      this.prisma.homework.findMany({
        where,
        skip,
        take: limit,
        select: {
          id: true,
          title: true,
          description: true,
          classId: true,
          subjectId: true,
          teacherId: true,
          dueDate: true,
          createdAt: true,
          subject: {
            select: {
              id: true,
              name: true,
              code: true,
            },
          },
          teacher: {
            select: {
              id: true,
              user: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                },
              },
            },
          },
        },
        orderBy: { dueDate: 'asc' },
      }),
      this.prisma.homework.count({ where }),
    ]);

    const enrichedHomeworks = await this.attachHomeworkFiles(homeworks);

    return {
      class: {
        id: classId,
      },
      homeworks: enrichedHomeworks,
      data: enrichedHomeworks,
      total,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get homework by ID
   * - TEACHER can view homework they assigned
   * - STUDENT can view homework assigned to their class
   */
  async findOne(
    id: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    const homework = await this.prisma.homework.findUnique({
      where: { id },
      include: {
        class: {
          select: {
            id: true,
            name: true,
            schoolId: true,
          },
        },
        subject: {
          select: {
            id: true,
            name: true,
            code: true,
          },
        },
        teacher: {
          include: {
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        },
      },
    });

    if (!homework) {
      throw new NotFoundException(`Homework with ID ${id} not found`);
    }

    // RBAC checks
    if (currentUser.role === Role.TEACHER) {
      if (!currentUser.schoolId) {
        throw new ForbiddenException(
          'Teacher must be associated with a school',
        );
      }

      const teacher = await this.prisma.teacher.findFirst({
        where: {
          userId: currentUser.userId,
        },
      });

      if (!teacher || homework.teacherId !== teacher.id) {
        throw new ForbiddenException(
          'Access denied. You can only view homework you assigned',
        );
      }
    } else if (currentUser.role === Role.STUDENT) {
      const student = await this.prisma.student.findFirst({
        where: {
          userId: currentUser.userId,
        },
      });

      if (!student) {
        throw new NotFoundException('Student profile not found');
      }

      if (homework.classId !== student.classId) {
        throw new ForbiddenException(
          'Access denied. You can only view homework for your class',
        );
      }
    } else if (
      currentUser.role === Role.SCHOOL_ADMIN ||
      currentUser.role === Role.SUPER_ADMIN
    ) {
      if (currentUser.schoolId && homework.class.schoolId !== currentUser.schoolId) {
        throw new ForbiddenException(
          'Access denied. You can only view homework for your school',
        );
      }
    } else {
      throw new ForbiddenException('Access denied to view homework');
    }

    const [enriched] = await this.attachHomeworkFiles([homework]);
    return enriched;
  }

  /**
   * Update homework
   * Only TEACHER can update homework they assigned
   */
  async update(
    id: string,
    updateHomeworkDto: UpdateHomeworkDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    const isTeacher = currentUser.role === Role.TEACHER;
    const isAdmin =
      currentUser.role === Role.SCHOOL_ADMIN ||
      currentUser.role === Role.SUPER_ADMIN;

    if (!isTeacher && !isAdmin) {
      throw new ForbiddenException('Only TEACHER or ADMIN can update homework');
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException('User must be associated with a school');
    }

    let teacherId: string | null = null;
    if (isTeacher) {
      const teacher = await this.prisma.teacher.findFirst({
        where: {
          userId: currentUser.userId,
        },
      });

      if (!teacher) {
        throw new NotFoundException('Teacher profile not found');
      }
      teacherId = teacher.id;
    }

    const homework = await this.prisma.homework.findUnique({
      where: { id },
    });

    if (!homework) {
      throw new NotFoundException(`Homework with ID ${id} not found`);
    }

    // Verify teacher owns this homework (if teacher)
    if (isTeacher && homework.teacherId !== teacherId) {
      throw new ForbiddenException(
        'Access denied. You can only update homework you assigned',
      );
    }

    // Validate due date if being updated
    if (updateHomeworkDto.dueDate) {
      const dueDateObj = new Date(updateHomeworkDto.dueDate);
      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);
      if (dueDateObj < startOfToday) {
        throw new BadRequestException('Due date cannot be in the past');
      }
    }

    const updatedHomework = await this.prisma.homework.update({
      where: { id },
      data: {
        ...(updateHomeworkDto.title && { title: updateHomeworkDto.title }),
        ...(updateHomeworkDto.description !== undefined && {
          description: updateHomeworkDto.description,
        }),
        ...(updateHomeworkDto.dueDate && {
          dueDate: new Date(updateHomeworkDto.dueDate),
        }),
        ...(updateHomeworkDto.subjectId && {
          subjectId: updateHomeworkDto.subjectId,
        }),
        ...(updateHomeworkDto.classId && {
          classId: updateHomeworkDto.classId,
        }),
      },
      include: {
        class: {
          select: {
            id: true,
            name: true,
          },
        },
        subject: {
          select: {
            id: true,
            name: true,
            code: true,
          },
        },
        teacher: {
          include: {
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        },
      },
    });

    const [enriched] = await this.attachHomeworkFiles([updatedHomework]);
    return enriched;
  }

  /**
   * Upload homework photos or PDF worksheets (Cloudflare R2 when configured, local uploads/ fallback)
   */
  async uploadAttachments(
    homeworkId: string,
    files: any[],
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (!Array.isArray(files) || files.length === 0) {
      throw new BadRequestException('Please select at least one photo or PDF file');
    }

    const homework = await this.verifyManageableHomework(homeworkId, currentUser);
    const rawMap = await loadRawHomeworkAttachmentsMap(this.prisma, [homeworkId]);
    const existing = rawMap.get(homeworkId)?.attachments || [];

    if (existing.length + files.length > 5) {
      throw new BadRequestException(
        `Maximum 5 attachments allowed per homework (currently ${existing.length})`,
      );
    }

    const schoolId = homework.class.schoolId || currentUser.schoolId!;
    const schoolSeg = sanitizeSegment(schoolId);
    const hwSeg = sanitizeSegment(homeworkId);
    const newlyAdded: HomeworkAttachmentRecord[] = [];

    for (const file of files) {
      const { normalizedMimeType } = await validateUploadedFile(file);
      const originalName = file.originalname || 'homework-file';
      const sanitizedOriginal = originalName.replace(/[^a-zA-Z0-9.-]/g, '_');
      const uniqueBase = `${Date.now()}_${randomBytes(4).toString('hex')}_${sanitizedOriginal}`;
      const attachmentId = `att-${randomBytes(6).toString('hex')}`;
      const isImg = isImageFile(originalName, normalizedMimeType);

      if (isImg) {
        const processed = await processImageToWebP(file.buffer, uniqueBase, {
          maxWidth: 1600,
          maxHeight: 1600,
          quality: 82,
          thumbWidth: 240,
          thumbHeight: 240,
        });

        if (this.r2Storage?.isEnabled()) {
          const objectKey = `schools/${schoolSeg}/homework/${hwSeg}/${processed.webpFileName}`;
          const thumbKey = `schools/${schoolSeg}/thumbnails/hw_${hwSeg}_${processed.thumbnailFileName}`;

          await Promise.all([
            this.r2Storage.uploadBuffer(objectKey, processed.webpBuffer, 'image/webp', {
              cacheControl: 'public, max-age=31536000',
            }),
            this.r2Storage.uploadBuffer(
              thumbKey,
              processed.thumbnailBuffer,
              'image/webp',
              { cacheControl: 'public, max-age=31536000' },
            ),
          ]);

          newlyAdded.push({
            id: attachmentId,
            fileName: processed.webpFileName,
            originalName,
            mimeType: 'image/webp',
            size: processed.size,
            kind: 'image',
            key: objectKey,
            thumbnailKey: thumbKey,
            uploadedByUserId: currentUser.userId,
            uploadedAt: new Date().toISOString(),
          });
        } else {
          const hwDir = path.join(getUploadsRoot(), 'homework', schoolSeg, hwSeg);
          if (!fs.existsSync(hwDir)) {
            fs.mkdirSync(hwDir, { recursive: true });
          }
          fs.writeFileSync(path.join(hwDir, processed.webpFileName), processed.webpBuffer);
          fs.writeFileSync(path.join(hwDir, processed.thumbnailFileName), processed.thumbnailBuffer);

          newlyAdded.push({
            id: attachmentId,
            fileName: processed.webpFileName,
            originalName,
            mimeType: 'image/webp',
            size: processed.size,
            kind: 'image',
            key: `uploads/homework/${schoolSeg}/${hwSeg}/${processed.webpFileName}`,
            thumbnailKey: `uploads/homework/${schoolSeg}/${hwSeg}/${processed.thumbnailFileName}`,
            uploadedByUserId: currentUser.userId,
            uploadedAt: new Date().toISOString(),
          });
        }
      } else {
        const safePdfName = uniqueBase.toLowerCase().endsWith('.pdf')
          ? uniqueBase
          : `${uniqueBase.replace(/\.[^/.]+$/, '')}.pdf`;

        if (this.r2Storage?.isEnabled()) {
          const objectKey = `schools/${schoolSeg}/homework/${hwSeg}/${safePdfName}`;
          await this.r2Storage.uploadBuffer(objectKey, file.buffer, 'application/pdf', {
            cacheControl: 'public, max-age=31536000',
          });

          newlyAdded.push({
            id: attachmentId,
            fileName: safePdfName,
            originalName,
            mimeType: 'application/pdf',
            size: file.size || file.buffer.length,
            kind: 'pdf',
            key: objectKey,
            thumbnailKey: null,
            uploadedByUserId: currentUser.userId,
            uploadedAt: new Date().toISOString(),
          });
        } else {
          const hwDir = path.join(getUploadsRoot(), 'homework', schoolSeg, hwSeg);
          if (!fs.existsSync(hwDir)) {
            fs.mkdirSync(hwDir, { recursive: true });
          }
          fs.writeFileSync(path.join(hwDir, safePdfName), file.buffer);

          newlyAdded.push({
            id: attachmentId,
            fileName: safePdfName,
            originalName,
            mimeType: 'application/pdf',
            size: file.size || file.buffer.length,
            kind: 'pdf',
            key: `uploads/homework/${schoolSeg}/${hwSeg}/${safePdfName}`,
            thumbnailKey: null,
            uploadedByUserId: currentUser.userId,
            uploadedAt: new Date().toISOString(),
          });
        }
      }
    }

    const mergedRaw = [...existing, ...newlyAdded];
    await saveHomeworkAttachmentsRecord(this.prisma, schoolId, homeworkId, mergedRaw);
    const resolved = await Promise.all(
      mergedRaw.map((att) => resolveHomeworkAttachmentView(att, this.r2Storage)),
    );

    return {
      homeworkId,
      attachments: resolved,
      attachmentUrl: resolved[0]?.url || null,
    };
  }

  /**
   * Delete a single attachment from a homework assignment
   */
  async removeAttachment(
    homeworkId: string,
    attachmentId: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    const homework = await this.verifyManageableHomework(homeworkId, currentUser);
    const rawMap = await loadRawHomeworkAttachmentsMap(this.prisma, [homeworkId]);
    const existing = rawMap.get(homeworkId)?.attachments || [];
    const target = existing.find((a) => a.id === attachmentId);
    if (!target) {
      throw new NotFoundException('Homework attachment not found');
    }

    await deleteHomeworkAttachmentStorage(target, this.r2Storage);
    const remainingRaw = existing.filter((a) => a.id !== attachmentId);
    await saveHomeworkAttachmentsRecord(
      this.prisma,
      homework.class.schoolId,
      homeworkId,
      remainingRaw,
    );
    const resolved = await Promise.all(
      remainingRaw.map((att) => resolveHomeworkAttachmentView(att, this.r2Storage)),
    );

    return {
      homeworkId,
      attachments: resolved,
      attachmentUrl: resolved[0]?.url || null,
    };
  }

  /**
   * Stream/download a homework attachment securely (handles both R2 and local fallback)
   */
  async downloadAttachment(
    homeworkId: string,
    attachmentId: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ): Promise<{ buffer: Buffer; fileName: string; mimeType: string }> {
    const homework = await this.prisma.homework.findUnique({
      where: { id: homeworkId },
      include: { class: { select: { id: true, schoolId: true } } },
    });

    if (!homework) {
      throw new NotFoundException(`Homework with ID ${homeworkId} not found`);
    }

    if (currentUser.role === Role.STUDENT) {
      const student = await this.prisma.student.findFirst({
        where: { userId: currentUser.userId },
        select: { classId: true },
      });
      if (!student || student.classId !== homework.classId) {
        throw new ForbiddenException('Access denied');
      }
    } else if (currentUser.role === Role.PARENT) {
      const parent = await this.prisma.parent.findFirst({
        where: { userId: currentUser.userId },
        select: { students: { select: { classId: true } } },
      });
      const classIds = (parent?.students || []).map((s) => s.classId);
      if (!classIds.includes(homework.classId)) {
        throw new ForbiddenException('Access denied');
      }
    } else if (
      currentUser.role === Role.TEACHER ||
      currentUser.role === Role.SCHOOL_ADMIN ||
      currentUser.role === Role.SUPER_ADMIN
    ) {
      if (currentUser.schoolId && homework.class.schoolId !== currentUser.schoolId) {
        throw new ForbiddenException('Access denied');
      }
    } else {
      throw new ForbiddenException('Access denied');
    }

    const rawMap = await loadRawHomeworkAttachmentsMap(this.prisma, [homeworkId]);
    const att = (rawMap.get(homeworkId)?.attachments || []).find(
      (a) => a.id === attachmentId,
    );
    if (!att) {
      throw new NotFoundException('Homework attachment not found');
    }

    if (
      this.r2Storage?.isEnabled() &&
      att.key &&
      this.r2Storage.isStructuredObjectKey(att.key)
    ) {
      const buffer = await this.r2Storage.getObjectBuffer(att.key);
      if (!buffer) {
        throw new NotFoundException('Attachment file not found in object storage');
      }
      return {
        buffer,
        fileName: att.originalName || att.fileName,
        mimeType: att.mimeType || 'application/octet-stream',
      };
    }

    const filePath = resolveLocalUploadAbsolutePath(att.key);
    if (!filePath || !fs.existsSync(filePath)) {
      throw new NotFoundException('Attachment file not found on server');
    }

    return {
      buffer: fs.readFileSync(filePath),
      fileName: att.originalName || att.fileName,
      mimeType: att.mimeType || 'application/octet-stream',
    };
  }

  /**
   * Delete homework
   * TEACHER can delete homework they assigned, ADMIN can delete any homework in their school
   */
  async remove(
    id: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    const homework = await this.verifyManageableHomework(id, currentUser);

    const rawMap = await loadRawHomeworkAttachmentsMap(this.prisma, [id]);
    const existingAttachments = rawMap.get(id)?.attachments || [];
    for (const att of existingAttachments) {
      await deleteHomeworkAttachmentStorage(att, this.r2Storage);
    }
    await saveHomeworkAttachmentsRecord(
      this.prisma,
      homework.class.schoolId,
      id,
      [],
    );

    await this.prisma.homework.delete({
      where: { id },
    });

    return {
      message: 'Homework deleted successfully',
    };
  }
}
