import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { ExamFormsModule } from '../exam-forms/exam-forms.module';
import { PdfController } from './pdf.controller';
import { PdfProcessor } from './pdf.processor';
import { PdfService } from './pdf.service';

@Module({
  imports: [PrismaModule, NotificationsModule, ExamFormsModule],
  controllers: [PdfController],
  providers: [PdfService, PdfProcessor],
  exports: [PdfService],
})
export class PdfModule {}
