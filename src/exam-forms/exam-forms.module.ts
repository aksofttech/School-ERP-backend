import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { PrismaModule } from '../prisma/prisma.module';
import { ExamFormsController } from './exam-forms.controller';
import { ExamFormsProcessor } from './exam-forms.processor';
import { ExamFormsService } from './exam-forms.service';

@Module({
  imports: [PrismaModule, NotificationsModule],
  controllers: [ExamFormsController],
  providers: [ExamFormsService, ExamFormsProcessor],
  exports: [ExamFormsService],
})
export class ExamFormsModule {}
