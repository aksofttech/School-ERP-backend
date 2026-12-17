import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Role } from '@prisma/client';
import { Response } from 'express';
import { CurrentUser } from '../common/decorators/user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { Roles, RolesGuard } from '../common/guards/roles.guard';
import {
  createUploadMulterOptions,
  validateUploadedFile,
} from '../common/utils/file-validation';
import { QUEUE_NAMES } from '../queue/queue.constants';
import { QueueService } from '../queue/queue.service';
import {
  ApproveExamFormDto,
  BulkAdmitCardsDto,
  PayExamFormDto,
  RejectExamFormDto,
  SaveExamRoomDto,
  SubmitExamFormDto,
  UpdateStudentCardMetaDto,
} from './dto/exam-form.dto';
import { ExamFormsService } from './exam-forms.service';

@Controller('exam-forms')
export class ExamFormsController {
  constructor(
    private readonly examFormsService: ExamFormsService,
    private readonly queueService: QueueService,
  ) {}

  /**
   * Public QR verification endpoint for Exam Hall Invigilators.
   * Validates HMAC signature & live DB approval status without exposing credentials.
   */
  @Get('verify-admit-card')
  verifyAdmitCard(@Query('token') token: string) {
    return this.examFormsService.verifyAdmitCardToken(token);
  }

  @Get('eligible-context')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PARENT, Role.STUDENT, Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  getEligibleContext(@CurrentUser() user: any) {
    return this.examFormsService.getEligibleContext({
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Get('rooms')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN, Role.TEACHER, Role.PARENT)
  listRooms(
    @Query('date') date: string | undefined,
    @Query('timeSlot') timeSlot: string | undefined,
    @CurrentUser() user: any,
  ) {
    return this.examFormsService.listRooms(
      { userId: user.userId, role: user.role, schoolId: user.schoolId },
      date,
      timeSlot,
    );
  }

  @Post('rooms')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  saveRoom(@Body() dto: SaveExamRoomDto, @CurrentUser() user: any) {
    return this.examFormsService.saveRoom(dto, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Post('upload-photo/:studentId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PARENT, Role.STUDENT, Role.SCHOOL_ADMIN, Role.SUPER_ADMIN, Role.TEACHER)
  @UseInterceptors(FileInterceptor('file', createUploadMulterOptions()))
  async uploadPhoto(
    @Param('studentId') studentId: string,
    @UploadedFile() file: any,
    @CurrentUser() user: any,
  ) {
    await validateUploadedFile(file);
    return this.examFormsService.uploadStudentPhoto(studentId, file, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Patch('student-meta/:studentId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PARENT, Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  updateStudentMeta(
    @Param('studentId') studentId: string,
    @Body() dto: UpdateStudentCardMetaDto,
    @CurrentUser() user: any,
  ) {
    return this.examFormsService.updateStudentCardMeta(studentId, dto, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Post('submit')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PARENT, Role.STUDENT, Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  submitForm(@Body() dto: SubmitExamFormDto, @CurrentUser() user: any) {
    return this.examFormsService.submitExamForm(dto, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Post(':id/pay')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PARENT, Role.STUDENT, Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  payForm(
    @Param('id') id: string,
    @Body() dto: PayExamFormDto,
    @CurrentUser() user: any,
  ) {
    return this.examFormsService.payExamForm(id, dto, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Get()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN, Role.TEACHER, Role.PARENT, Role.STUDENT)
  listForms(
    @Query('status') status: string | undefined,
    @Query('examId') examId: string | undefined,
    @Query('classId') classId: string | undefined,
    @CurrentUser() user: any,
  ) {
    return this.examFormsService.listExamForms(
      { status, examId, classId },
      { userId: user.userId, role: user.role, schoolId: user.schoolId },
    );
  }

  @Patch(':id/approve')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  approveForm(
    @Param('id') id: string,
    @Body() dto: ApproveExamFormDto,
    @CurrentUser() user: any,
  ) {
    return this.examFormsService.approveExamForm(id, dto, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Patch(':id/reject')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  rejectForm(
    @Param('id') id: string,
    @Body() dto: RejectExamFormDto,
    @CurrentUser() user: any,
  ) {
    return this.examFormsService.rejectExamForm(id, dto, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Get(':id/admit-card')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN, Role.TEACHER, Role.PARENT, Role.STUDENT)
  async downloadSingleAdmitCard(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @Res() res: Response,
  ) {
    const { buffer, fileName } =
      await this.examFormsService.generateSingleAdmitCardPdf(id, {
        userId: user.userId,
        role: user.role,
        schoolId: user.schoolId,
      });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Content-Length', buffer.length);
    return res.status(HttpStatus.OK).send(buffer);
  }

  @Get('id-card/:studentId/pdf')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN, Role.TEACHER, Role.PARENT, Role.STUDENT)
  async downloadSingleIdCard(
    @Param('studentId') studentId: string,
    @CurrentUser() user: any,
    @Res() res: Response,
  ) {
    const { buffer, fileName } =
      await this.examFormsService.generateSingleIdCardPdf(studentId, {
        userId: user.userId,
        role: user.role,
        schoolId: user.schoolId,
      });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Content-Length', buffer.length);
    return res.status(HttpStatus.OK).send(buffer);
  }

  @Post('bulk-admit-cards/:classId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  bulkAdmitCards(
    @Param('classId') classId: string,
    @Body() dto: BulkAdmitCardsDto,
    @CurrentUser() user: any,
  ) {
    return this.examFormsService.enqueueBulkClassDocs(
      'bulk-admit-cards',
      classId,
      dto,
      { userId: user.userId, role: user.role, schoolId: user.schoolId },
    );
  }

  @Post('bulk-id-cards/:classId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  bulkIdCards(
    @Param('classId') classId: string,
    @Body() dto: BulkAdmitCardsDto,
    @CurrentUser() user: any,
  ) {
    return this.examFormsService.enqueueBulkClassDocs(
      'bulk-id-cards',
      classId,
      dto,
      { userId: user.userId, role: user.role, schoolId: user.schoolId },
    );
  }

  @Get('job-status/:jobId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN, Role.TEACHER, Role.PARENT, Role.STUDENT)
  getJobStatus(@Param('jobId') jobId: string, @CurrentUser() user: any) {
    return this.queueService.getJobStatus(QUEUE_NAMES.PDF_GENERATION, jobId, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Get('secure-download/:fileName')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN, Role.TEACHER, Role.PARENT, Role.STUDENT)
  async downloadSecurePdf(
    @Param('fileName') fileName: string,
    @CurrentUser() user: any,
    @Res() res: Response,
  ) {
    const resolved = await this.examFormsService.resolveSecureDownload(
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
