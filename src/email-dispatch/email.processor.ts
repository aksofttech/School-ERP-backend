import { Injectable, OnModuleInit } from '@nestjs/common';
import { Process, Processor } from '@nestjs/bull';
import type { Job } from 'bull';
import { JOB_NAMES, QUEUE_NAMES } from '../queue/queue.constants';
import { QueueService } from '../queue/queue.service';
import { JobProgressSnapshot } from '../queue/queue.types';
import {
  EmailDispatchService,
  QueuedEmailJobPayload,
} from './email-dispatch.service';

@Injectable()
@Processor(QUEUE_NAMES.EMAIL_DISPATCH)
export class EmailProcessor implements OnModuleInit {
  constructor(
    private readonly emailDispatchService: EmailDispatchService,
    private readonly queueService: QueueService,
  ) {}

  onModuleInit(): void {
    for (const jobName of [
      JOB_NAMES.SEND_FEE_REMINDERS,
      JOB_NAMES.SEND_BULK_EMAIL,
    ]) {
      this.queueService.registerHandler<QueuedEmailJobPayload>(
        QUEUE_NAMES.EMAIL_DISPATCH,
        jobName,
        async (ctx) =>
          this.emailDispatchService.processEmailDispatchJob(ctx.data, (p) =>
            ctx.updateProgress(p),
          ),
      );
    }
  }

  private runBullJob(job: Job<QueuedEmailJobPayload>) {
    return this.emailDispatchService.processEmailDispatchJob(
      job.data,
      async (progress: JobProgressSnapshot) => {
        await job.progress(progress);
      },
    );
  }

  @Process(JOB_NAMES.SEND_FEE_REMINDERS)
  handleFeeReminders(job: Job<QueuedEmailJobPayload>) {
    return this.runBullJob(job);
  }

  @Process(JOB_NAMES.SEND_BULK_EMAIL)
  handleBulkEmail(job: Job<QueuedEmailJobPayload>) {
    return this.runBullJob(job);
  }
}
