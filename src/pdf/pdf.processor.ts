import { Injectable, OnModuleInit } from '@nestjs/common';
import { Process, Processor } from '@nestjs/bull';
import type { Job } from 'bull';
import { JOB_NAMES, QUEUE_NAMES } from '../queue/queue.constants';
import { QueueService } from '../queue/queue.service';
import { JobProgressSnapshot } from '../queue/queue.types';
import { PdfService, QueuedPdfJobPayload } from './pdf.service';

@Injectable()
@Processor(QUEUE_NAMES.PDF_GENERATION)
export class PdfProcessor implements OnModuleInit {
  constructor(
    private readonly pdfService: PdfService,
    private readonly queueService: QueueService,
  ) {}

  onModuleInit(): void {
    const pdfJobNames = [
      JOB_NAMES.GENERATE_REPORT_CARD,
      JOB_NAMES.GENERATE_CLASS_REPORT_CARDS,
      JOB_NAMES.GENERATE_FEE_RECEIPT,
      JOB_NAMES.GENERATE_ID_CARD,
    ];
    for (const jobName of pdfJobNames) {
      this.queueService.registerHandler<QueuedPdfJobPayload>(
        QUEUE_NAMES.PDF_GENERATION,
        jobName,
        async (ctx) =>
          this.pdfService.processPdfJob(ctx.data, (progress) =>
            ctx.updateProgress(progress),
          ),
      );
    }
  }

  private async runBullJob(job: Job<QueuedPdfJobPayload>) {
    return this.pdfService.processPdfJob(
      job.data,
      async (progress: JobProgressSnapshot) => {
        await job.progress(progress);
      },
    );
  }

  @Process(JOB_NAMES.GENERATE_REPORT_CARD)
  handleReportCard(job: Job<QueuedPdfJobPayload>) {
    return this.runBullJob(job);
  }

  @Process(JOB_NAMES.GENERATE_CLASS_REPORT_CARDS)
  handleClassReportCards(job: Job<QueuedPdfJobPayload>) {
    return this.runBullJob(job);
  }

  @Process(JOB_NAMES.GENERATE_FEE_RECEIPT)
  handleFeeReceipt(job: Job<QueuedPdfJobPayload>) {
    return this.runBullJob(job);
  }

  @Process(JOB_NAMES.GENERATE_ID_CARD)
  handleIdCard(job: Job<QueuedPdfJobPayload>) {
    return this.runBullJob(job);
  }
}
