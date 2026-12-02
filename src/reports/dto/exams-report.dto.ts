import { IsOptional, IsUUID, IsEnum } from 'class-validator';
import { Type } from 'class-transformer';
import { ExamType } from '@prisma/client';
import { PaginationDto } from '../../common/utils/pagination.dto';

export class ExamsReportDto extends PaginationDto {
  @IsOptional()
  @IsUUID()
  @Type(() => String)
  studentId?: string;

  @IsOptional()
  @IsUUID()
  @Type(() => String)
  classId?: string;

  @IsOptional()
  @IsUUID()
  @Type(() => String)
  examId?: string;

  @IsOptional()
  @IsEnum(ExamType)
  examType?: ExamType;
}
