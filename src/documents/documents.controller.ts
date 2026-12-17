import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  Res,
  HttpStatus,
  UseGuards,
  UseInterceptors,
  UploadedFile,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Response } from 'express';
import { DocumentsService } from './documents.service';
import { UploadDocumentDto } from './dto/upload-document.dto';
import {
  createUploadMulterOptions,
  validateUploadedFile,
} from '../common/utils/file-validation';
import { UpdateDocumentDto } from './dto/update-document.dto';
import { ListDocumentsDto } from './dto/list-documents.dto';
import { PaginationDto } from '../common/utils/pagination.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard, Roles } from '../common/guards/roles.guard';
import { CurrentUser } from '../common/decorators/user.decorator';
import { Role } from '@prisma/client';

@Controller('documents')
@UseGuards(JwtAuthGuard, RolesGuard)
export class DocumentsController {
  constructor(private readonly documentsService: DocumentsService) {}

  @Post('upload')
  @Roles(Role.SCHOOL_ADMIN, Role.TEACHER)
  @UseInterceptors(FileInterceptor('file', createUploadMulterOptions()))
  async uploadDocument(
    @Body() uploadDocumentDto: UploadDocumentDto,
    @UploadedFile() file: any,
    @CurrentUser() user: any,
  ) {
    await validateUploadedFile(file);

    return this.documentsService.uploadDocument(uploadDocumentDto, file, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Get()
  findAll(
    @Query() listDocumentsDto: ListDocumentsDto,
    @CurrentUser() user: any,
  ) {
    return this.documentsService.findAll(listDocumentsDto, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Get('student/:studentId')
  getStudentDocuments(
    @Param('studentId') studentId: string,
    @Query() paginationDto: PaginationDto,
    @CurrentUser() user: any,
  ) {
    return this.documentsService.getStudentDocuments(
      studentId,
      {
        userId: user.userId,
        role: user.role,
        schoolId: user.schoolId,
      },
      paginationDto,
    );
  }

  @Get(':id/url')
  getDocumentUrl(@Param('id') id: string, @CurrentUser() user: any) {
    return this.documentsService.getDocumentUrl(id, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Get(':id/download')
  async downloadDocument(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @Res() res: Response,
  ) {
    const { buffer, fileName, fileType } =
      await this.documentsService.getDocumentFile(id, {
        userId: user.userId,
        role: user.role,
        schoolId: user.schoolId,
      });
    res.setHeader('Content-Type', fileType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${fileName.replace(/["\r\n]/g, '_')}"`,
    );
    res.setHeader('Content-Length', buffer.length);
    return res.status(HttpStatus.OK).send(buffer);
  }

  @Patch(':id')
  @Roles(Role.SCHOOL_ADMIN, Role.TEACHER)
  update(
    @Param('id') id: string,
    @Body() updateDocumentDto: UpdateDocumentDto,
    @CurrentUser() user: any,
  ) {
    return this.documentsService.update(id, updateDocumentDto, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Delete(':id')
  @Roles(Role.SCHOOL_ADMIN, Role.TEACHER)
  remove(@Param('id') id: string, @CurrentUser() user: any) {
    return this.documentsService.remove(id, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }
}
