import { Injectable } from '@nestjs/common';
import { Process, Processor } from '@nestjs/bull';
import type { Job } from 'bull';
import { JOB_NAMES, QUEUE_NAMES } from '../queue/queue.constants';
import { ScheduledTasksService } from './scheduled-tasks.service';

@Injectable()
@Processor(QUEUE_NAMES.CRON_TASKS)
export class CronProcessor {
  constructor(private readonly scheduledTasksService: ScheduledTasksService) {}

  @Process(JOB_NAMES.MIDNIGHT_ATTENDANCE_REPORT)
  async handleMidnightAttendanceReport(job: Job<any>) {
    await job.progress({ percentage: 10, stage: 'Computing daily/monthly attendance...' });
    const result = await this.scheduledTasksService.runMidnightAttendanceSummary();
    await job.progress({ percentage: 100, stage: 'Completed' });
    return result;
  }

  @Process(JOB_NAMES.MONTHLY_FEE_INVOICES)
  async handleMonthlyFeeInvoices(job: Job<any>) {
    await job.progress({ percentage: 10, stage: 'Generating monthly fee invoices...' });
    const result =
      await this.scheduledTasksService.runMonthlyFeeInvoiceGeneration(
        new Date(),
        job.data?.schoolId,
      );
    await job.progress({ percentage: 100, stage: 'Completed' });
    return result;
  }
}
