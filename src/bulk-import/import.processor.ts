import { Injectable, OnModuleInit } from '@nestjs/common';
import { Process, Processor } from '@nestjs/bull';
import type { Job } from 'bull';
import { BulkImportService, QueuedImportJobPayload } from './bulk-import.service';
import { JOB_NAMES, QUEUE_NAMES } from '../queue/queue.constants';
import { QueueService } from '../queue/queue.service';
import { JobProgressSnapshot } from '../queue/queue.types';

@Injectable()
@Processor(QUEUE_NAMES.BULK_IMPORT)
export class ImportProcessor implements OnModuleInit {
  constructor(
    private readonly bulkImportService: BulkImportService,
    private readonly queueService: QueueService,
  ) {}

  onModuleInit(): void {
    this.queueService.registerHandler<QueuedImportJobPayload>(
      QUEUE_NAMES.BULK_IMPORT,
      JOB_NAMES.IMPORT_STUDENTS,
      async (ctx) =>
        this.bulkImportService.processQueuedImport(ctx.data, (progress) =>
          ctx.updateProgress(progress),
        ),
    );
    this.queueService.registerHandler<QueuedImportJobPayload>(
      QUEUE_NAMES.BULK_IMPORT,
      JOB_NAMES.IMPORT_TEACHERS,
      async (ctx) =>
        this.bulkImportService.processQueuedImport(ctx.data, (progress) =>
          ctx.updateProgress(progress),
        ),
    );
  }

  @Process(JOB_NAMES.IMPORT_STUDENTS)
  async handleStudentImport(job: Job<QueuedImportJobPayload>) {
    return this.bulkImportService.processQueuedImport(
      job.data,
      async (progress: JobProgressSnapshot) => {
        await job.progress(progress);
      },
    );
  }

  @Process(JOB_NAMES.IMPORT_TEACHERS)
  async handleTeacherImport(job: Job<QueuedImportJobPayload>) {
    return this.bulkImportService.processQueuedImport(
      job.data,
      async (progress: JobProgressSnapshot) => {
        await job.progress(progress);
      },
    );
  }
}
