import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import { CurrentUser } from '../common/decorators/user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { Roles, RolesGuard } from '../common/guards/roles.guard';
import { QUEUE_NAMES } from '../queue/queue.constants';
import { QueueService } from '../queue/queue.service';
import { EmailDispatchService } from './email-dispatch.service';

export class TriggerFeeRemindersDto {
  @IsOptional()
  @IsBoolean()
  onlyOverdue?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(5000)
  delayMs?: number;
}

export class BulkEmailDispatchDto {
  @IsString()
  subject: string;

  @IsString()
  message: string;

  @IsOptional()
  @IsIn(['ALL_PARENTS', 'ALL_TEACHERS', 'ALL_STUDENTS'])
  audience?: 'ALL_PARENTS' | 'ALL_TEACHERS' | 'ALL_STUDENTS';

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  emails?: string[];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(5000)
  delayMs?: number;
}

@Controller('email-dispatch')
@UseGuards(JwtAuthGuard, RolesGuard)
export class EmailDispatchController {
  constructor(
    private readonly emailDispatchService: EmailDispatchService,
    private readonly queueService: QueueService,
  ) {}

  @Post('fee-reminders')
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  triggerFeeReminders(
    @Body() dto: TriggerFeeRemindersDto,
    @CurrentUser() user: any,
  ) {
    return this.emailDispatchService.enqueueFeeReminders(user, dto);
  }

  @Post('bulk')
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  triggerBulkDispatch(
    @Body() dto: BulkEmailDispatchDto,
    @CurrentUser() user: any,
  ) {
    return this.emailDispatchService.enqueueBulkAnnouncementEmail(dto, user);
  }

  @Get('status/:jobId')
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  getStatus(@Param('jobId') jobId: string, @CurrentUser() user: any) {
    return this.queueService.getJobStatus(QUEUE_NAMES.EMAIL_DISPATCH, jobId, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }
}
