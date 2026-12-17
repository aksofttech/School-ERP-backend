import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import * as crypto from 'crypto';
import * as fs from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { NotificationsService } from '../notifications/notifications.service';
import { JOB_NAMES, QUEUE_NAMES } from '../queue/queue.constants';
import { QueueService } from '../queue/queue.service';
import { JobProgressSnapshot } from '../queue/queue.types';
import { R2StorageService } from '../common/storage/r2-storage.service';
import { PrismaService } from '../prisma/prisma.service';
import { ExportDataService, ExportRequester } from './export-data.service';
import {
  applyDatasetControls,
  renderExcelBuffer,
  renderHtmlPdfToFile,
  renderPdfBuffer,
  renderPdfToFile,
  streamExcelToFile,
} from './export.renderer';
import {
  ExportFormat,
  ExportType,
  QueuedExportJobPayload,
  SYNC_ROW_THRESHOLD,
} from './export.types';

const EXPORT_UPLOAD_ROOT = join(process.cwd(), 'uploads', 'exports');

const EXPORT_ALLOWED_ROLES: Record<ExportType, Role[]> = {
  'student-attendance': [Role.SUPER_ADMIN, Role.SCHOOL_ADMIN, Role.TEACHER],
  'teacher-attendance': [Role.SUPER_ADMIN, Role.SCHOOL_ADMIN, Role.TEACHER],
  'fee-receipt': [
    Role.SUPER_ADMIN,
    Role.SCHOOL_ADMIN,
    Role.STUDENT,
    Role.PARENT,
  ],
  'fee-defaulters': [Role.SUPER_ADMIN, Role.SCHOOL_ADMIN],
  'fee-collection': [Role.SUPER_ADMIN, Role.SCHOOL_ADMIN],
  payroll: [Role.SUPER_ADMIN, Role.SCHOOL_ADMIN],
  'report-card': [
    Role.SUPER_ADMIN,
    Role.SCHOOL_ADMIN,
    Role.TEACHER,
    Role.STUDENT,
    Role.PARENT,
  ],
  'class-report-cards': [Role.SUPER_ADMIN, Role.SCHOOL_ADMIN, Role.TEACHER],
  'admit-card': [
    Role.SUPER_ADMIN,
    Role.SCHOOL_ADMIN,
    Role.TEACHER,
    Role.STUDENT,
    Role.PARENT,
  ],
  timetable: [
    Role.SUPER_ADMIN,
    Role.SCHOOL_ADMIN,
    Role.TEACHER,
    Role.STUDENT,
    Role.PARENT,
  ],
  students: [Role.SUPER_ADMIN, Role.SCHOOL_ADMIN, Role.TEACHER],
  teachers: [Role.SUPER_ADMIN, Role.SCHOOL_ADMIN],
  staff: [Role.SUPER_ADMIN, Role.SCHOOL_ADMIN],
  transport: [Role.SUPER_ADMIN, Role.SCHOOL_ADMIN],
  library: [Role.SUPER_ADMIN, Role.SCHOOL_ADMIN, Role.TEACHER],
};

function sanitizeSegment(value: string): string {
  return String(value || 'default').replace(/[^a-zA-Z0-9_-]/g, '');
}

function getMimeType(format: ExportFormat): string {
  return format === 'xlsx'
    ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    : 'application/pdf';
}

export type ExportRequestResult =
  | {
      mode: 'sync';
      buffer: Buffer;
      contentType: string;
      fileName: string;
      rowCount: number;
    }
  | {
      mode: 'async';
      async: true;
      jobId: string;
      queue: string;
      status: 'waiting';
      rowCount: number;
      message: string;
    };

@Injectable()
export class ExportService {
  constructor(
    private readonly exportDataService: ExportDataService,
    @Optional() private readonly queueService?: QueueService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly r2Storage?: R2StorageService,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  assertAllowedForRole(type: ExportType, role: Role): void {
    const allowed = EXPORT_ALLOWED_ROLES[type];
    if (!allowed) {
      throw new BadRequestException(`Unsupported export type: ${type}`);
    }
    if (!allowed.includes(role)) {
      throw new ForbiddenException(
        `Role ${role} is not allowed to export ${type}`,
      );
    }
  }

  /**
   * Rule 1 (Sync < 500 rows): stream ExcelJS / PDFKit buffer immediately.
   * Rule 2 (Async >= 500 rows or complex HTML): enqueue to BullMQ/in-process worker
   * and notify the user when ready.
   */
  async handleExportRequest(
    type: ExportType,
    query: Record<string, any>,
    requester: ExportRequester,
  ): Promise<ExportRequestResult> {
    this.assertAllowedForRole(type, requester.role);

    const format: ExportFormat = query.format === 'pdf' ? 'pdf' : 'xlsx';
    const schoolId = await this.exportDataService.resolveSchoolId(requester);
    const rawDataset = await this.exportDataService.buildDataset(
      type,
      query,
      requester,
      format,
    );
    const dataset = applyDatasetControls(rawDataset, query);

    const shouldRunAsync =
      Boolean(dataset.forceAsync) || dataset.rows.length >= SYNC_ROW_THRESHOLD;

    if (!shouldRunAsync) {
      const buffer =
        format === 'xlsx'
          ? await renderExcelBuffer(dataset)
          : await renderPdfBuffer(dataset);

      const safeBase = sanitizeSegment(dataset.fileNameBase) || 'export';
      const fileName = `${safeBase}.${format}`;

      if (format === 'pdf' && this.r2Storage?.isEnabled()) {
        const archiveName = `${safeBase}-${Date.now()}-${crypto.randomUUID().slice(0, 6)}.pdf`;
        await this.r2Storage
          .uploadBuffer(
            `schools/${sanitizeSegment(schoolId)}/exports/${archiveName}`,
            buffer,
            'application/pdf',
            {
              cacheControl: 'private, max-age=86400',
              contentDisposition: `attachment; filename="${fileName}"`,
              metadata: { schoolId, type, mode: 'sync' },
            },
          )
          .catch(() => undefined);
      }

      return {
        mode: 'sync',
        buffer,
        contentType: getMimeType(format),
        fileName,
        rowCount: dataset.rows.length,
      };
    }

    if (!this.queueService) {
      throw new BadRequestException(
        'Background export queue is currently unavailable',
      );
    }

    const queued = await this.queueService.enqueue<QueuedExportJobPayload>(
      QUEUE_NAMES.EXPORT_GENERATION,
      JOB_NAMES.RUN_EXPORT,
      {
        type,
        format,
        query,
        schoolId,
        requestedByUserId: requester.userId,
        requestedByRole: requester.role,
      },
    );

    return {
      mode: 'async',
      async: true,
      jobId: queued.jobId,
      queue: queued.queue,
      status: queued.status,
      rowCount: dataset.rows.length,
      message:
        'Processing started. You will receive a notification with a download link once the file is ready.',
    };
  }

  async processExportJob(
    payload: QueuedExportJobPayload,
    onProgress: (progress: JobProgressSnapshot) => Promise<void>,
  ) {
    await onProgress({ percentage: 10, stage: 'Fetching report records...' });

    const rawDataset = await this.exportDataService.buildDataset(
      payload.type,
      payload.query || {},
      {
        userId: payload.requestedByUserId,
        role: payload.requestedByRole as Role,
        schoolId: payload.schoolId,
      },
      payload.format,
    );
    const dataset = applyDatasetControls(rawDataset, payload.query || {});

    const useR2 = Boolean(this.r2Storage?.isEnabled());
    const safeSchool = sanitizeSegment(payload.schoolId);
    const outDir = useR2
      ? join(tmpdir(), 'school-erp-exports', safeSchool)
      : join(EXPORT_UPLOAD_ROOT, safeSchool);
    await fs.promises.mkdir(outDir, { recursive: true });

    const safeBase = sanitizeSegment(dataset.fileNameBase) || payload.type;
    const ext = payload.format === 'xlsx' ? 'xlsx' : 'pdf';
    const fileName = `${safeBase}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${ext}`;
    const filePath = join(outDir, fileName);

    let statSize = 0;
    const downloadUrl = `/export/download/${fileName}`;
    let publicUrl = `/uploads/exports/${safeSchool}/${fileName}`;
    let r2Key: string | undefined;

    try {
      if (ext === 'xlsx') {
        await streamExcelToFile(dataset, filePath, onProgress);
      } else if (dataset.htmlContent) {
        await onProgress({
          percentage: 40,
          stage: 'Rendering PDF pages in background worker...',
        });
        await renderHtmlPdfToFile(dataset.htmlContent, filePath, dataset);
      } else {
        await onProgress({ percentage: 45, stage: 'Writing PDF report...' });
        await renderPdfToFile(dataset, filePath);
      }

      const stat = await fs.promises.stat(filePath);
      statSize = stat.size;

      if (useR2 && this.r2Storage) {
        const uploaded = await this.r2Storage.uploadFile(
          `schools/${safeSchool}/exports/${fileName}`,
          filePath,
          getMimeType(ext),
          {
            cacheControl: 'private, max-age=86400',
            contentDisposition: `attachment; filename="${fileName}"`,
            metadata: { schoolId: payload.schoolId, type: payload.type },
          },
        );
        r2Key = uploaded.key;
        publicUrl = uploaded.publicUrl || uploaded.url;
      }
    } finally {
      if (useR2) {
        await fs.promises.unlink(filePath).catch(() => undefined);
      }
    }

    if (this.notificationsService && payload.requestedByUserId) {
      await this.notificationsService
        .create({
          userId: payload.requestedByUserId,
          schoolId: payload.schoolId,
          title: `Export Ready: ${dataset.title}`,
          message: `${dataset.title} (${dataset.rows.length} rows) is ready. Download: ${downloadUrl}`,
          type: 'SYSTEM',
        })
        .catch(() => undefined);
    }

    await onProgress({
      percentage: 100,
      processedRows: dataset.rows.length,
      totalRows: dataset.rows.length,
      stage: 'Export ready for download',
    });

    return {
      fileName,
      downloadUrl,
      publicUrl,
      ...(r2Key ? { r2Key } : {}),
      sizeBytes: statSize,
      rowCount: dataset.rows.length,
      title: dataset.title,
    };
  }

  async resolveDownloadFilePath(
    rawFileName: string,
    schoolId?: string,
    role?: Role,
  ): Promise<{ filePath: string; contentType: string }> {
    const safeFile = basename(rawFileName);
    const isXlsx = safeFile.endsWith('.xlsx');
    const isPdf = safeFile.endsWith('.pdf');
    if (!safeFile || safeFile !== rawFileName || (!isXlsx && !isPdf)) {
      throw new BadRequestException('Invalid export filename');
    }

    const contentType = getMimeType(isXlsx ? 'xlsx' : 'pdf');

    if (schoolId) {
      const scopedPath = join(
        EXPORT_UPLOAD_ROOT,
        sanitizeSegment(schoolId),
        safeFile,
      );
      if (fs.existsSync(scopedPath)) {
        return { filePath: scopedPath, contentType };
      }
    }

    if (role === Role.SUPER_ADMIN && fs.existsSync(EXPORT_UPLOAD_ROOT)) {
      const dirs = await fs.promises.readdir(EXPORT_UPLOAD_ROOT, {
        withFileTypes: true,
      });
      for (const dir of dirs) {
        if (!dir.isDirectory()) continue;
        const candidate = join(EXPORT_UPLOAD_ROOT, dir.name, safeFile);
        if (fs.existsSync(candidate)) {
          return { filePath: candidate, contentType };
        }
      }
    }

    throw new NotFoundException('Export file not found');
  }

  async resolveDownloadFile(
    rawFileName: string,
    schoolId?: string,
    role?: Role,
  ): Promise<{
    filePath?: string;
    buffer?: Buffer;
    contentType: string;
    fileName: string;
  }> {
    const safeFile = basename(rawFileName);
    const isXlsx = safeFile.endsWith('.xlsx');
    const isPdf = safeFile.endsWith('.pdf');
    if (!safeFile || safeFile !== rawFileName || (!isXlsx && !isPdf)) {
      throw new BadRequestException('Invalid export filename');
    }

    const contentType = getMimeType(isXlsx ? 'xlsx' : 'pdf');

    try {
      const local = await this.resolveDownloadFilePath(safeFile, schoolId, role);
      return { filePath: local.filePath, contentType: local.contentType, fileName: safeFile };
    } catch (err) {
      if (!(err instanceof NotFoundException) || !this.r2Storage?.isEnabled()) {
        throw err;
      }
    }

    const schoolIdsToCheck: string[] = [];
    if (schoolId) {
      schoolIdsToCheck.push(sanitizeSegment(schoolId));
    } else if (role === Role.SUPER_ADMIN && this.prisma) {
      const schools = await this.prisma.school.findMany({
        select: { id: true },
        take: 100,
      });
      schools.forEach((s) => schoolIdsToCheck.push(sanitizeSegment(s.id)));
    }

    for (const sSeg of schoolIdsToCheck) {
      const buffer = await this.r2Storage
        .getObjectBuffer(`schools/${sSeg}/exports/${safeFile}`)
        .catch(() => null);
      if (buffer) {
        return { buffer, contentType, fileName: safeFile };
      }
    }

    throw new NotFoundException('Export file not found');
  }
}
