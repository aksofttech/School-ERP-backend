import { Injectable, OnModuleInit } from '@nestjs/common';
import { Process, Processor } from '@nestjs/bull';
import type { Job } from 'bull';
import { JOB_NAMES, QUEUE_NAMES } from '../queue/queue.constants';
import { QueueService } from '../queue/queue.service';
import { ExportService } from './export.service';
import { QueuedExportJobPayload } from './export.types';

@Injectable()
@Processor(QUEUE_NAMES.EXPORT_GENERATION)
export class ExportProcessor implements OnModuleInit {
  constructor(
    private readonly exportService: ExportService,
    private readonly queueService: QueueService,
  ) {}

  onModuleInit(): void {
    this.queueService.registerHandler<QueuedExportJobPayload>(
      QUEUE_NAMES.EXPORT_GENERATION,
      JOB_NAMES.RUN_EXPORT,
      async (ctx) =>
        this.exportService.processExportJob(ctx.data, (progress) =>
          ctx.updateProgress(progress),
        ),
    );
  }

  @Process(JOB_NAMES.RUN_EXPORT)
  handleExportJob(job: Job<QueuedExportJobPayload>) {
    return this.exportService.processExportJob(job.data, async (progress) => {
      await job.progress(progress);
    });
  }
}
