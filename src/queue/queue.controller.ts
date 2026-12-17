import {
  BadRequestException,
  Controller,
  Get,
  Param,
  UseGuards,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { CurrentUser } from '../common/decorators/user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { Roles, RolesGuard } from '../common/guards/roles.guard';
import { QUEUE_NAMES, QueueName } from './queue.constants';
import { QueueService } from './queue.service';

@Controller('queue')
@UseGuards(JwtAuthGuard, RolesGuard)
export class QueueController {
  constructor(private readonly queueService: QueueService) {}

  @Get('health')
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  getQueueHealth() {
    return this.queueService.getQueueStats();
  }

  @Get('jobs/:queue/:jobId')
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN, Role.TEACHER, Role.PARENT, Role.STUDENT)
  getJobStatus(
    @Param('queue') queue: string,
    @Param('jobId') jobId: string,
    @CurrentUser() user: any,
  ) {
    const allowedQueues = Object.values(QUEUE_NAMES) as string[];
    if (!allowedQueues.includes(queue)) {
      throw new BadRequestException(`Unknown queue "${queue}"`);
    }

    return this.queueService.getJobStatus(queue as QueueName, jobId, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }
}
