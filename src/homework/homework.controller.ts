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
  UseGuards,
  UseInterceptors,
  UploadedFiles,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { Response } from 'express';
import { HomeworkService } from './homework.service';
import { CreateHomeworkDto } from './dto/create-homework.dto';
import { UpdateHomeworkDto } from './dto/update-homework.dto';
import { ListHomeworkDto } from './dto/list-homework.dto';
import { PaginationDto } from '../common/utils/pagination.dto';
import { createUploadMulterOptions } from '../common/utils/file-validation';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard, Roles } from '../common/guards/roles.guard';
import { CurrentUser } from '../common/decorators/user.decorator';
import { Role } from '@prisma/client';

@Controller('homework')
@UseGuards(JwtAuthGuard, RolesGuard)
export class HomeworkController {
  constructor(private readonly homeworkService: HomeworkService) {}

  @Post()
  @Roles(Role.TEACHER, Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  create(
    @Body() createHomeworkDto: CreateHomeworkDto,
    @CurrentUser() user: any,
  ) {
    return this.homeworkService.create(createHomeworkDto, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Get()
  @Roles(Role.TEACHER, Role.STUDENT, Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  findAll(@Query() listHomeworkDto: ListHomeworkDto, @CurrentUser() user: any) {
    return this.homeworkService.findAll(listHomeworkDto, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Get('class/:classId')
  @Roles(Role.TEACHER, Role.STUDENT, Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  findByClass(
    @Param('classId') classId: string,
    @Query() paginationDto: PaginationDto,
    @CurrentUser() user: any,
  ) {
    return this.homeworkService.findByClass(
      classId,
      {
        userId: user.userId,
        role: user.role,
        schoolId: user.schoolId,
      },
      paginationDto,
    );
  }

  @Get(':id')
  @Roles(Role.TEACHER, Role.STUDENT, Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  findOne(@Param('id') id: string, @CurrentUser() user: any) {
    return this.homeworkService.findOne(id, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Patch(':id')
  @Roles(Role.TEACHER, Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  update(
    @Param('id') id: string,
    @Body() updateHomeworkDto: UpdateHomeworkDto,
    @CurrentUser() user: any,
  ) {
    return this.homeworkService.update(id, updateHomeworkDto, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Post(':id/attachments')
  @Roles(Role.TEACHER, Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  @UseInterceptors(FilesInterceptor('files', 5, createUploadMulterOptions()))
  uploadAttachments(
    @Param('id') id: string,
    @UploadedFiles() files: any[],
    @CurrentUser() user: any,
  ) {
    return this.homeworkService.uploadAttachments(id, files, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Get(':id/attachments/:attachmentId/download')
  @Roles(
    Role.TEACHER,
    Role.STUDENT,
    Role.PARENT,
    Role.SCHOOL_ADMIN,
    Role.SUPER_ADMIN,
  )
  async downloadAttachment(
    @Param('id') id: string,
    @Param('attachmentId') attachmentId: string,
    @CurrentUser() user: any,
    @Res() res: Response,
  ) {
    const file = await this.homeworkService.downloadAttachment(id, attachmentId, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${file.fileName.replace(/["\r\n]/g, '')}"`,
    );
    res.send(file.buffer);
  }

  @Delete(':id/attachments/:attachmentId')
  @Roles(Role.TEACHER, Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  removeAttachment(
    @Param('id') id: string,
    @Param('attachmentId') attachmentId: string,
    @CurrentUser() user: any,
  ) {
    return this.homeworkService.removeAttachment(id, attachmentId, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }

  @Delete(':id')
  @Roles(Role.TEACHER, Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  remove(@Param('id') id: string, @CurrentUser() user: any) {
    return this.homeworkService.remove(id, {
      userId: user.userId,
      role: user.role,
      schoolId: user.schoolId,
    });
  }
}
