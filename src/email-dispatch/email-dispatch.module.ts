import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { EmailDispatchController } from './email-dispatch.controller';
import { EmailDispatchService } from './email-dispatch.service';
import { EmailProcessor } from './email.processor';

@Module({
  imports: [PrismaModule, NotificationsModule],
  controllers: [EmailDispatchController],
  providers: [EmailDispatchService, EmailProcessor],
  exports: [EmailDispatchService],
})
export class EmailDispatchModule {}
