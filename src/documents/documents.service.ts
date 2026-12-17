import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { UploadDocumentDto } from './dto/upload-document.dto';
import { UpdateDocumentDto } from './dto/update-document.dto';
import { ListDocumentsDto } from './dto/list-documents.dto';
import { PaginatedResult, PaginationDto, normalizePagination } from '../common/utils/pagination.dto';
import { R2StorageService } from '../common/storage/r2-storage.service';
import { Role } from '@prisma/client';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { isImageFile, processImageToWebP } from '../common/utils/image-processor';

function sanitizeSegment(value: string): string {
  return String(value || 'default').replace(/[^a-zA-Z0-9_-]/g, '');
}

@Injectable()
export class DocumentsService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly r2Storage?: R2StorageService,
  ) {}

  /**
   * Generate local/object filename for document storage
   */
  private generateFilePath(studentId: string, fileName: string): string {
    const timestamp = Date.now();
    const randomString = randomBytes(4).toString('hex');
    const sanitizedFileName = fileName.replace(/[^a-zA-Z0-9.-]/g, '_');
    return `${studentId}_${timestamp}_${randomString}_${sanitizedFileName}`;
  }

  private deriveThumbnailKey(docKey?: string | null, schoolId?: string): string | null {
    if (!docKey) return null;
    const base = path.basename(docKey).replace(/\.[^/.]+$/, '');
    const thumbFile = `thumb_${base}.webp`;
    if (this.r2Storage?.isStructuredObjectKey(docKey)) {
      const normalized = this.r2Storage.normalizeKey(docKey);
      const parts = normalized.split('/');
      if (parts[0] === 'schools' && parts[1]) {
        return `schools/${parts[1]}/thumbnails/${thumbFile}`;
      }
    }
    if (schoolId) {
      return `schools/${sanitizeSegment(schoolId)}/thumbnails/${thumbFile}`;
    }
    return null;
  }

  private async assertDocumentAccess(
    document: { studentId: string; schoolId: string },
    currentUser: { userId: string; role: Role; schoolId?: string },
  ): Promise<void> {
    if (currentUser.role === Role.STUDENT) {
      const student = await this.prisma.student.findFirst({
        where: { userId: currentUser.userId },
        select: { id: true },
      });

      if (!student || student.id !== document.studentId) {
        throw new ForbiddenException(
          'Access denied. You can only view your own documents',
        );
      }
    } else if (currentUser.role === Role.PARENT) {
      const parent = await this.prisma.parent.findFirst({
        where: { userId: currentUser.userId },
        select: { students: { select: { id: true } } },
      });

      if (!parent) {
        throw new NotFoundException('Parent profile not found');
      }

      const linkedStudentIds = parent.students.map((s) => s.id);
      if (!linkedStudentIds.includes(document.studentId)) {
        throw new ForbiddenException(
          'Access denied. You can only view documents for your linked students',
        );
      }
    } else if (
      currentUser.role === Role.SCHOOL_ADMIN ||
      currentUser.role === Role.TEACHER
    ) {
      if (!currentUser.schoolId || document.schoolId !== currentUser.schoolId) {
        throw new ForbiddenException(
          'Access denied. You can only view documents from your school',
        );
      }
    }
  }

  private async enrichDocumentUrls<
    T extends {
      id: string;
      fileName: string;
      fileType: string;
      s3Key?: string | null;
      s3Url?: string | null;
    },
  >(doc: T, schoolId?: string): Promise<T & { thumbnailUrl: string | null }> {
    let resolvedUrl = doc.s3Url || null;
    let thumbnailUrl: string | null = null;
    const isImg = isImageFile(doc.fileName, doc.fileType);

    if (
      this.r2Storage?.isEnabled() &&
      doc.s3Key &&
      this.r2Storage.isStructuredObjectKey(doc.s3Key)
    ) {
      resolvedUrl =
        (await this.r2Storage.resolveAccessibleUrl(doc.s3Key, {
          inline: true,
          contentType: doc.fileType,
        })) || resolvedUrl;

      if (isImg) {
        const thumbKey = this.deriveThumbnailKey(doc.s3Key, schoolId);
        if (thumbKey) {
          thumbnailUrl = await this.r2Storage.resolveAccessibleUrl(thumbKey, {
            inline: true,
            contentType: 'image/webp',
          });
        }
      }

      return {
        ...doc,
        s3Url: resolvedUrl,
        thumbnailUrl,
      };
    }

    if (isImg && resolvedUrl) {
      const thumbName = doc.s3Key
        ? `thumb_${path.basename(doc.s3Key).replace(/\.[^/.]+$/, '')}.webp`
        : null;
      const thumbDiskPath = thumbName
        ? path.join(process.cwd(), 'uploads', 'thumbnails', thumbName)
        : null;
      thumbnailUrl =
        thumbDiskPath && fs.existsSync(thumbDiskPath)
          ? `/uploads/thumbnails/${thumbName}`
          : `/uploads/thumbnail?src=${encodeURIComponent(resolvedUrl)}&w=160&h=160`;
    }

    return {
      ...doc,
      s3Url: resolvedUrl,
      thumbnailUrl,
    };
  }

  /**
   * Upload document (S3 ready)
   * SCHOOL_ADMIN/TEACHER can upload documents
   */
  async uploadDocument(
    uploadDocumentDto: UploadDocumentDto,
    file: any,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (
      currentUser.role !== Role.SCHOOL_ADMIN &&
      currentUser.role !== Role.TEACHER
    ) {
      throw new ForbiddenException(
        'Only SCHOOL_ADMIN and TEACHER can upload documents',
      );
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException('User must be associated with a school');
    }

    const { studentId, fileName, fileType, documentType, description } =
      uploadDocumentDto;

    // Verify student exists and belongs to school
    const student = await this.prisma.student.findUnique({
      where: { id: studentId },
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    });

    if (!student) {
      throw new NotFoundException(`Student with ID ${studentId} not found`);
    }

    if (student.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only upload documents for students in your school',
      );
    }

    // Generate storage key / filename
    let finalFileName = fileName;
    let finalFileType = fileType;
    let finalSize = file.size;
    let localFileName = this.generateFilePath(studentId, fileName);
    let storedKey = localFileName;
    let storedUrl = `/uploads/documents/${localFileName}`;
    let thumbnailUrl: string | null = null;
    let uploadBuffer: Buffer = file.buffer;
    let thumbnailBuffer: Buffer | null = null;
    let thumbnailFileName: string | null = null;

    if (isImageFile(fileName, file?.mimetype || fileType)) {
      const processed = await processImageToWebP(file.buffer, localFileName);
      localFileName = processed.webpFileName;
      storedKey = localFileName;
      finalFileName = fileName.replace(/\.[^/.]+$/, '') + '.webp';
      finalFileType = 'image/webp';
      finalSize = processed.size;
      uploadBuffer = processed.webpBuffer;
      thumbnailBuffer = processed.thumbnailBuffer;
      thumbnailFileName = processed.thumbnailFileName;
    }

    if (this.r2Storage?.isEnabled()) {
      const safeSchool = sanitizeSegment(currentUser.schoolId);
      const safeStudent = sanitizeSegment(studentId);
      const r2Key = `schools/${safeSchool}/documents/${safeStudent}/${localFileName}`;
      const uploaded = await this.r2Storage.uploadBuffer(
        r2Key,
        uploadBuffer,
        finalFileType || file?.mimetype || 'application/octet-stream',
        {
          cacheControl: 'private, max-age=31536000',
          metadata: {
            studentId,
            schoolId: currentUser.schoolId,
            documentType: String(documentType),
          },
        },
      );
      storedKey = uploaded.key;
      storedUrl = uploaded.publicUrl || uploaded.url;

      if (thumbnailBuffer && thumbnailFileName) {
        const thumbKey = `schools/${safeSchool}/thumbnails/${thumbnailFileName}`;
        const thumbUpload = await this.r2Storage.uploadBuffer(
          thumbKey,
          thumbnailBuffer,
          'image/webp',
          { cacheControl: 'public, max-age=604800' },
        );
        thumbnailUrl = thumbUpload.publicUrl || thumbUpload.url;
      }
    } else {
      const uploadDir = path.join(process.cwd(), 'uploads', 'documents');
      const thumbDir = path.join(process.cwd(), 'uploads', 'thumbnails');

      if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
      }

      if (thumbnailBuffer && thumbnailFileName) {
        if (!fs.existsSync(thumbDir)) {
          fs.mkdirSync(thumbDir, { recursive: true });
        }
        fs.writeFileSync(path.join(uploadDir, localFileName), uploadBuffer);
        fs.writeFileSync(path.join(thumbDir, thumbnailFileName), thumbnailBuffer);
        thumbnailUrl = `/uploads/thumbnails/${thumbnailFileName}`;
      } else {
        fs.writeFileSync(path.join(uploadDir, localFileName), uploadBuffer);
      }
      storedUrl = `/uploads/documents/${localFileName}`;
    }

    // Save to database
    const document = await this.prisma.document.create({
      data: {
        studentId,
        fileName: finalFileName,
        fileType: finalFileType,
        documentType,
        description: description || null,
        s3Key: storedKey,
        s3Url: storedUrl,
        fileSize: finalSize,
        uploadedBy: currentUser.userId,
        schoolId: currentUser.schoolId,
      },
      include: {
        student: {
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
        uploadedByUser: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    });

    return {
      ...document,
      thumbnailUrl,
    };
  }

  /**
   * Get presigned/accessible URL for document download
   * Access control based on user role
   */
  async getDocumentUrl(
    documentId: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    const document = await this.prisma.document.findUnique({
      where: { id: documentId },
      include: {
        student: true,
      },
    });

    if (!document) {
      throw new NotFoundException(`Document with ID ${documentId} not found`);
    }

    await this.assertDocumentAccess(document, currentUser);

    if (
      this.r2Storage?.isEnabled() &&
      document.s3Key &&
      this.r2Storage.isStructuredObjectKey(document.s3Key)
    ) {
      const presignedUrl = await this.r2Storage.getSignedDownloadUrl(
        document.s3Key,
        {
          fileName: document.fileName,
          contentType: document.fileType,
          expiresIn: 3600,
        },
      );

      return {
        documentId: document.id,
        fileName: document.fileName,
        fileType: document.fileType,
        downloadUrl: presignedUrl,
        expiresIn: 3600,
      };
    }

    return {
      documentId: document.id,
      fileName: document.fileName,
      fileType: document.fileType,
      downloadUrl: document.s3Url || `/documents/${document.id}/download`,
      expiresIn: null,
    };
  }

  async getDocumentFile(
    documentId: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ): Promise<{ buffer: Buffer; fileName: string; fileType: string }> {
    const document = await this.prisma.document.findUnique({
      where: { id: documentId },
    });

    if (!document) {
      throw new NotFoundException(`Document with ID ${documentId} not found`);
    }

    await this.assertDocumentAccess(document, currentUser);

    if (
      this.r2Storage?.isEnabled() &&
      document.s3Key &&
      this.r2Storage.isStructuredObjectKey(document.s3Key)
    ) {
      const buffer = await this.r2Storage.getObjectBuffer(document.s3Key);
      if (buffer) {
        return {
          buffer,
          fileName: document.fileName,
          fileType: document.fileType || 'application/octet-stream',
        };
      }
    }

    if (document.s3Key) {
      const diskPath = path.join(
        process.cwd(),
        'uploads',
        'documents',
        path.basename(document.s3Key),
      );
      if (fs.existsSync(diskPath)) {
        return {
          buffer: await fs.promises.readFile(diskPath),
          fileName: document.fileName,
          fileType: document.fileType || 'application/octet-stream',
        };
      }
    }

    throw new NotFoundException('Document file content not found in storage');
  }

  /**
   * List documents
   * Access control based on user role
   */
  async findAll(
    listDocumentsDto: ListDocumentsDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ): Promise<PaginatedResult<any>> {
    const { studentId, documentType } = listDocumentsDto;
    const { page, limit, skip } = normalizePagination(listDocumentsDto, 10);

    const where: any = {};
    if (currentUser.schoolId) {
      where.schoolId = currentUser.schoolId;
    }

    if (currentUser.role === Role.STUDENT) {
      const student = await this.prisma.student.findFirst({
        where: { userId: currentUser.userId },
        select: { id: true },
      });

      if (!student) {
        throw new NotFoundException('Student profile not found');
      }

      where.studentId = student.id;
    } else if (currentUser.role === Role.PARENT) {
      const parent = await this.prisma.parent.findFirst({
        where: { userId: currentUser.userId },
        include: { students: { select: { id: true } } },
      });

      if (!parent) {
        throw new NotFoundException('Parent profile not found');
      }

      const linkedStudentIds = parent.students.map((s) => s.id);
      where.studentId = { in: linkedStudentIds };

      if (studentId && !linkedStudentIds.includes(studentId)) {
        throw new ForbiddenException(
          'Access denied. You can only view documents for your linked students',
        );
      }
    }

    if (studentId) {
      where.studentId = studentId;
    }

    if (documentType) {
      where.documentType = documentType;
    }

    const [rawData, total] = await Promise.all([
      this.prisma.document.findMany({
        where,
        skip,
        take: limit,
        include: {
          student: {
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
          uploadedByUser: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.document.count({ where }),
    ]);

    const data = await Promise.all(
      rawData.map((doc) => this.enrichDocumentUrls(doc, doc.schoolId)),
    );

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
   * Get student documents
   * Access control based on user role
   */
  async getStudentDocuments(
    studentId: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
    paginationDto?: PaginationDto,
  ) {
    // Verify student exists
    const student = await this.prisma.student.findUnique({
      where: { id: studentId },
      select: {
        id: true,
        rollNumber: true,
        schoolId: true,
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    });

    if (!student) {
      throw new NotFoundException(`Student with ID ${studentId} not found`);
    }

    // Access control
    if (currentUser.role === Role.STUDENT) {
      const currentStudent = await this.prisma.student.findFirst({
        where: { userId: currentUser.userId },
        select: { id: true },
      });

      if (!currentStudent || currentStudent.id !== studentId) {
        throw new ForbiddenException(
          'Access denied. You can only view your own documents',
        );
      }
    } else if (currentUser.role === Role.PARENT) {
      const parent = await this.prisma.parent.findFirst({
        where: { userId: currentUser.userId },
        select: { students: { select: { id: true } } },
      });

      if (!parent) {
        throw new NotFoundException('Parent profile not found');
      }

      const linkedStudentIds = parent.students.map((s) => s.id);
      if (!linkedStudentIds.includes(studentId)) {
        throw new ForbiddenException(
          'Access denied. You can only view documents for your linked students',
        );
      }
    } else if (
      currentUser.role === Role.SCHOOL_ADMIN ||
      currentUser.role === Role.TEACHER
    ) {
      if (!currentUser.schoolId || student.schoolId !== currentUser.schoolId) {
        throw new ForbiddenException(
          'Access denied. You can only view documents for students in your school',
        );
      }
    }

    const { page, limit, skip } = normalizePagination(paginationDto, 50);
    const where = {
      studentId,
      ...(currentUser.schoolId ? { schoolId: currentUser.schoolId } : {}),
    };

    const [documents, total] = await Promise.all([
      this.prisma.document.findMany({
        where,
        skip,
        take: limit,
        select: {
          id: true,
          fileName: true,
          fileType: true,
          s3Key: true,
          s3Url: true,
          fileSize: true,
          documentType: true,
          description: true,
          studentId: true,
          createdAt: true,
          uploadedByUser: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.document.count({ where }),
    ]);

    const enrichedDocuments = await Promise.all(
      documents.map((doc) => this.enrichDocumentUrls(doc, student.schoolId)),
    );

    return {
      student: {
        id: student.id,
        name: `${student.user.firstName} ${student.user.lastName}`,
        rollNumber: student.rollNumber,
      },
      documents: enrichedDocuments,
      data: enrichedDocuments,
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
   * Update document metadata
   * SCHOOL_ADMIN/TEACHER can update
   */
  async update(
    id: string,
    updateDocumentDto: UpdateDocumentDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (
      currentUser.role !== Role.SCHOOL_ADMIN &&
      currentUser.role !== Role.TEACHER
    ) {
      throw new ForbiddenException(
        'Only SCHOOL_ADMIN and TEACHER can update documents',
      );
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException('User must be associated with a school');
    }

    const document = await this.prisma.document.findUnique({
      where: { id },
    });

    if (!document) {
      throw new NotFoundException(`Document with ID ${id} not found`);
    }

    if (document.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only update documents from your school',
      );
    }

    return this.prisma.document.update({
      where: { id },
      data: {
        ...(updateDocumentDto.description !== undefined
          ? { description: updateDocumentDto.description }
          : {}),
        ...(updateDocumentDto.documentType !== undefined
          ? { documentType: updateDocumentDto.documentType }
          : {}),
      },
      include: {
        student: {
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
  }

  /**
   * Delete document
   * SCHOOL_ADMIN/TEACHER can delete
   */
  async remove(
    id: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (
      currentUser.role !== Role.SCHOOL_ADMIN &&
      currentUser.role !== Role.TEACHER
    ) {
      throw new ForbiddenException(
        'Only SCHOOL_ADMIN and TEACHER can delete documents',
      );
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException('User must be associated with a school');
    }

    const document = await this.prisma.document.findUnique({
      where: { id },
    });

    if (!document) {
      throw new NotFoundException(`Document with ID ${id} not found`);
    }

    if (document.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only delete documents from your school',
      );
    }

    if (
      this.r2Storage?.isEnabled() &&
      document.s3Key &&
      this.r2Storage.isStructuredObjectKey(document.s3Key)
    ) {
      await this.r2Storage.deleteObject(document.s3Key).catch(() => undefined);
      if (isImageFile(document.fileName, document.fileType)) {
        const thumbKey = this.deriveThumbnailKey(
          document.s3Key,
          document.schoolId,
        );
        if (thumbKey) {
          await this.r2Storage.deleteObject(thumbKey).catch(() => undefined);
        }
      }
    } else if (document.s3Key) {
      const filePath = path.join(
        process.cwd(),
        'uploads',
        'documents',
        path.basename(document.s3Key),
      );
      await fs.promises.unlink(filePath).catch(() => undefined);
    }

    await this.prisma.document.delete({
      where: { id },
    });

    return {
      message: 'Document deleted successfully',
    };
  }
}
