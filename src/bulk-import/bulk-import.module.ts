import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { BulkImportController } from './bulk-import.controller';
import { BulkImportService } from './bulk-import.service';
import { ImportProcessor } from './import.processor';

@Module({
  imports: [PrismaModule, NotificationsModule],
  controllers: [BulkImportController],
  providers: [BulkImportService, ImportProcessor],
  exports: [BulkImportService],
})
export class BulkImportModule {}
