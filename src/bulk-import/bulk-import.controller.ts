import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Response } from 'express';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard, Roles } from '../common/guards/roles.guard';
import { CurrentUser } from '../common/decorators/user.decorator';
import { QUEUE_NAMES } from '../queue/queue.constants';
import { QueueService } from '../queue/queue.service';
import { BulkImportService } from './bulk-import.service';
import {
  BulkImportEntityQueryDto,
  CommitBulkImportDto,
  ValidateBulkRowsDto,
} from './dto/bulk-import.dto';
import {
  MAX_SPREADSHEET_SIZE_BYTES,
  buildSpreadsheetTemplateCsv,
} from './spreadsheet-parser';

@Controller('bulk-import')
@UseGuards(JwtAuthGuard, RolesGuard)
export class BulkImportController {
  constructor(
    private readonly bulkImportService: BulkImportService,
    private readonly queueService: QueueService,
  ) {}

  @Get('template')
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  downloadTemplate(
    @Query() query: BulkImportEntityQueryDto,
    @Res() res: Response,
  ) {
    const csv = buildSpreadsheetTemplateCsv(query.entity);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${query.entity}-import-template.csv"`,
    );
    return res.send(csv);
  }

  @Post('dry-run')
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_SPREADSHEET_SIZE_BYTES },
      fileFilter: (_req, file, cb) => {
        const name = (file?.originalname || '').toLowerCase();
        if (!name.endsWith('.csv') && !name.endsWith('.xlsx')) {
          return cb(
            new BadRequestException('Sirf .xlsx (Excel) ya .csv file upload karein'),
            false,
          );
        }
        return cb(null, true);
      },
    }),
  )
  dryRunUpload(
    @UploadedFile() file: any,
    @Query() query: BulkImportEntityQueryDto,
    @CurrentUser() user: any,
  ) {
    if (!file) {
      throw new BadRequestException('Spreadsheet file (.xlsx ya .csv) zaroori hai');
    }
    return this.bulkImportService.dryRunUpload(query.entity, file, user);
  }

  @Post('validate-rows')
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  async validateRows(
    @Body() dto: ValidateBulkRowsDto,
    @CurrentUser() user: any,
  ) {
    const schoolId = await this.bulkImportService.resolveSchoolId(user);
    return this.bulkImportService.validateRows(dto.entity, dto.rows, schoolId);
  }

  @Post('commit')
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  commitImport(
    @Body() dto: CommitBulkImportDto,
    @CurrentUser() user: any,
  ) {
    return this.bulkImportService.commitImport(
      dto.entity,
      dto.rows,
      user,
      dto.skipInvalid ?? false,
    );
  }

  /**
   * Direct multipart spreadsheet upload -> saves to uploads/temp -> enqueues background job.
   * Redis receives only the disk filePath, never the raw file buffer.
   */
  @Post('async-upload')
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_SPREADSHEET_SIZE_BYTES },
      fileFilter: (_req, file, cb) => {
        const name = (file?.originalname || '').toLowerCase();
        if (!name.endsWith('.csv') && !name.endsWith('.xlsx')) {
          return cb(
            new BadRequestException('Sirf .xlsx (Excel) ya .csv file upload karein'),
            false,
          );
        }
        return cb(null, true);
      },
    }),
  )
  asyncUploadImport(
    @UploadedFile() file: any,
    @Query() query: BulkImportEntityQueryDto,
    @CurrentUser() user: any,
  ) {
    if (!file) {
      throw new BadRequestException('Spreadsheet file (.xlsx ya .csv) zaroori hai');
    }
    return this.bulkImportService.enqueueUploadImport(
      query.entity,
      file,
      user,
      true,
    );
  }

  /**
   * Async Dry-Run commit -> stores rows to temp file on disk and processes in 100-row batches.
   */
  @Post('commit-async')
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  commitImportAsync(
    @Body() dto: CommitBulkImportDto,
    @CurrentUser() user: any,
  ) {
    return this.bulkImportService.enqueueCommitImport(
      dto.entity,
      dto.rows,
      user,
      dto.skipInvalid ?? false,
    );
  }

  /**
   * Frontend 2-second polling endpoint for bulk import job progress & result.
   */
  @Get(['status/:jobId', 'import-status/:jobId'])
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  getImportStatus(@Param('jobId') jobId: string, @CurrentUser() user: any) {
    return this.queueService.getJobStatus(QUEUE_NAMES.BULK_IMPORT, jobId, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }
}
