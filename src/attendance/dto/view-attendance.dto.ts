import { IsOptional, IsUUID, IsDateString, IsString } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { PaginationDto } from '../../common/utils/pagination.dto';

export class ViewAttendanceDto extends PaginationDto {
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

export class AttendanceReportsQueryDto extends ViewAttendanceDto {
  @IsOptional()
  @IsString()
  type?: string;

  @IsOptional()
  @IsDateString()
  start?: string;

  @IsOptional()
  @IsDateString()
  end?: string;
}
