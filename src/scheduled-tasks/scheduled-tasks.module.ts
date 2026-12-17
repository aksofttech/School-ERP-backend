import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { CronProcessor } from './cron.processor';
import { ScheduledTasksController } from './scheduled-tasks.controller';
import { ScheduledTasksService } from './scheduled-tasks.service';

@Module({
  imports: [PrismaModule, NotificationsModule],
  controllers: [ScheduledTasksController],
  providers: [ScheduledTasksService, CronProcessor],
  exports: [ScheduledTasksService],
})
export class ScheduledTasksModule {}
