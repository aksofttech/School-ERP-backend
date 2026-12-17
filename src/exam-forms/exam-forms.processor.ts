import { Injectable, OnModuleInit } from '@nestjs/common';
import { Process, Processor } from '@nestjs/bull';
import type { Job } from 'bull';
import { JOB_NAMES, QUEUE_NAMES } from '../queue/queue.constants';
import { QueueService } from '../queue/queue.service';
import { JobProgressSnapshot } from '../queue/queue.types';
import { ExamFormsService } from './exam-forms.service';
import { QueuedBulkExamDocsPayload } from './exam-forms.types';

@Injectable()
@Processor(QUEUE_NAMES.PDF_GENERATION)
export class ExamFormsProcessor implements OnModuleInit {
  constructor(
    private readonly examFormsService: ExamFormsService,
    private readonly queueService: QueueService,
  ) {}

  onModuleInit(): void {
    const jobNames = [
      JOB_NAMES.GENERATE_CLASS_ADMIT_CARDS,
      JOB_NAMES.GENERATE_CLASS_ID_CARDS,
    ];
    for (const name of jobNames) {
      this.queueService.registerHandler<QueuedBulkExamDocsPayload>(
        QUEUE_NAMES.PDF_GENERATION,
        name,
        async (ctx) =>
          this.examFormsService.processBulkJob(ctx.data, (progress) =>
            ctx.updateProgress(progress),
          ),
      );
    }
  }

  private async runJob(job: Job<QueuedBulkExamDocsPayload>) {
    return this.examFormsService.processBulkJob(
      job.data,
      async (progress: JobProgressSnapshot) => {
        await job.progress(progress);
      },
    );
  }

  @Process(JOB_NAMES.GENERATE_CLASS_ADMIT_CARDS)
  handleClassAdmitCards(job: Job<QueuedBulkExamDocsPayload>) {
    return this.runJob(job);
  }

  @Process(JOB_NAMES.GENERATE_CLASS_ID_CARDS)
  handleClassIdCards(job: Job<QueuedBulkExamDocsPayload>) {
    return this.runJob(job);
  }
}
