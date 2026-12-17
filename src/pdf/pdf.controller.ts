import {
  Controller,
  Get,
  HttpStatus,
  Param,
  Post,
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
import { PdfService } from './pdf.service';

@Controller('pdf')
@UseGuards(JwtAuthGuard, RolesGuard)
export class PdfController {
  constructor(
    private readonly pdfService: PdfService,
    private readonly queueService: QueueService,
  ) {}

  @Post('report-card/:studentId')
  @Roles(
    Role.SCHOOL_ADMIN,
    Role.SUPER_ADMIN,
    Role.TEACHER,
    Role.STUDENT,
    Role.PARENT,
  )
  queueReportCard(
    @Param('studentId') studentId: string,
    @Query('examId') examId: string | undefined,
    @CurrentUser() user: any,
  ) {
    return this.pdfService.enqueueReportCard(studentId, user, examId);
  }

  @Post('class-report-cards/:classId')
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN, Role.TEACHER)
  queueClassReportCards(
    @Param('classId') classId: string,
    @Query('examId') examId: string | undefined,
    @CurrentUser() user: any,
  ) {
    return this.pdfService.enqueueClassReportCards(classId, user, examId);
  }

  @Post('fee-receipt/:feeId')
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN, Role.PARENT)
  queueFeeReceipt(@Param('feeId') feeId: string, @CurrentUser() user: any) {
    return this.pdfService.enqueueFeeReceipt(feeId, user);
  }

  @Post('id-card/:studentId')
  @Roles(
    Role.SCHOOL_ADMIN,
    Role.SUPER_ADMIN,
    Role.TEACHER,
    Role.STUDENT,
    Role.PARENT,
  )
  queueIdCard(@Param('studentId') studentId: string, @CurrentUser() user: any) {
    return this.pdfService.enqueueIdCard(studentId, user);
  }

  @Get('status/:jobId')
  @Roles(
    Role.SCHOOL_ADMIN,
    Role.SUPER_ADMIN,
    Role.TEACHER,
    Role.STUDENT,
    Role.PARENT,
  )
  getPdfStatus(@Param('jobId') jobId: string, @CurrentUser() user: any) {
    return this.queueService.getJobStatus(QUEUE_NAMES.PDF_GENERATION, jobId, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Get('download/:fileName')
  @Roles(
    Role.SCHOOL_ADMIN,
    Role.SUPER_ADMIN,
    Role.TEACHER,
    Role.STUDENT,
    Role.PARENT,
  )
  async downloadPdf(
    @Param('fileName') fileName: string,
    @CurrentUser() user: any,
    @Res() res: Response,
  ) {
    const resolved = await this.pdfService.resolveDownloadFile(
      fileName,
      user.schoolId,
      user.role,
    );
    res.setHeader('Content-Type', 'application/pdf');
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
}
