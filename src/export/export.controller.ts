import {
  Controller,
  Get,
  HttpStatus,
  Param,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { Response } from 'express';
import { CurrentUser } from '../common/decorators/user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { Roles, RolesGuard } from '../common/guards/roles.guard';
import { QUEUE_NAMES } from '../queue/queue.constants';
import { QueueService } from '../queue/queue.service';
import { ExportQueryDto } from './dto/export-query.dto';
import { ExportService } from './export.service';
import type { ExportType } from './export.types';

@Controller('export')
@UseGuards(JwtAuthGuard, RolesGuard)
export class ExportController {
  constructor(
    private readonly exportService: ExportService,
    private readonly queueService: QueueService,
  ) {}

  @Get('status/:jobId')
  @Roles(
    Role.SUPER_ADMIN,
    Role.SCHOOL_ADMIN,
    Role.TEACHER,
    Role.STUDENT,
    Role.PARENT,
  )
  getExportStatus(@Param('jobId') jobId: string, @CurrentUser() user: any) {
    return this.queueService.getJobStatus(QUEUE_NAMES.EXPORT_GENERATION, jobId, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Get('download/:fileName')
  @Roles(
    Role.SUPER_ADMIN,
    Role.SCHOOL_ADMIN,
    Role.TEACHER,
    Role.STUDENT,
    Role.PARENT,
  )
  async downloadExportFile(
    @Param('fileName') fileName: string,
    @CurrentUser() user: any,
    @Res() res: Response,
  ) {
    const resolved = await this.exportService.resolveDownloadFile(
      fileName,
      user.schoolId,
      user.role,
    );
    res.setHeader('Content-Type', resolved.contentType);
    if (resolved.buffer) {
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${resolved.fileName}"`,
      );
      res.setHeader('Content-Length', resolved.buffer.length);
      return res.status(HttpStatus.OK).send(resolved.buffer);
    }
    return res.download(resolved.filePath!, resolved.fileName);
  }

  @Get(':type')
  @Roles(
    Role.SUPER_ADMIN,
    Role.SCHOOL_ADMIN,
    Role.TEACHER,
    Role.STUDENT,
    Role.PARENT,
  )
  async exportReport(
    @Param('type') type: ExportType,
    @Query() query: ExportQueryDto,
    @CurrentUser() user: any,
    @Res() res: Response,
  ) {
    const result = await this.exportService.handleExportRequest(type, query, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });

    if (result.mode === 'async') {
      return res.status(HttpStatus.ACCEPTED).json(result);
    }

    res.setHeader('Content-Type', result.contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${result.fileName}"`,
    );
    res.setHeader('Content-Length', result.buffer.length);
    return res.status(HttpStatus.OK).send(result.buffer);
  }
}
