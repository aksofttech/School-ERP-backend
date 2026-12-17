import { IsOptional, IsUUID, IsDateString } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { PaginationDto } from '../../common/utils/pagination.dto';

export class AttendanceReportDto extends PaginationDto {
  @IsOptional()
  @Transform(({ value }) => (value === '' ? undefined : value))
  @IsUUID()
  @Type(() => String)
  studentId?: string;

  @IsOptional()
  @Transform(({ value }) => (value === '' ? undefined : value))
  @IsUUID()
  @Type(() => String)
  classId?: string;

  @IsOptional()
  @Transform(({ value }) => (value === '' || value === 'ALL' ? undefined : value))
  @IsUUID()
  @Type(() => String)
  sectionId?: string;

  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsDateString()
  endDate?: string;
}
