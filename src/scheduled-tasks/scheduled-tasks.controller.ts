import { Controller, Post, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { CurrentUser } from '../common/decorators/user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { Roles, RolesGuard } from '../common/guards/roles.guard';
import { JOB_NAMES, QUEUE_NAMES } from '../queue/queue.constants';
import { QueueService } from '../queue/queue.service';

@Controller('scheduled-tasks')
@UseGuards(JwtAuthGuard, RolesGuard)
export class ScheduledTasksController {
  constructor(private readonly queueService: QueueService) {}

  @Post('attendance-summary')
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  triggerAttendanceSummary(@CurrentUser() user: any) {
    return this.queueService.enqueue(
      QUEUE_NAMES.CRON_TASKS,
      JOB_NAMES.MIDNIGHT_ATTENDANCE_REPORT,
      {
        schoolId: user.schoolId,
        requestedByUserId: user.userId,
      },
    );
  }

  @Post('monthly-invoices')
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  triggerMonthlyInvoices(@CurrentUser() user: any) {
    return this.queueService.enqueue(
      QUEUE_NAMES.CRON_TASKS,
      JOB_NAMES.MONTHLY_FEE_INVOICES,
      {
        schoolId: user.schoolId,
        requestedByUserId: user.userId,
      },
    );
  }
}
