import { Module } from '@nestjs/common';
import { AttendanceModule } from '../attendance/attendance.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PrismaModule } from '../prisma/prisma.module';
import { ExportController } from './export.controller';
import { ExportDataService } from './export-data.service';
import { ExportProcessor } from './export.processor';
import { ExportService } from './export.service';

@Module({
  imports: [PrismaModule, NotificationsModule, AttendanceModule],
  controllers: [ExportController],
  providers: [ExportDataService, ExportService, ExportProcessor],
  exports: [ExportService, ExportDataService],
})
export class ExportModule {}
