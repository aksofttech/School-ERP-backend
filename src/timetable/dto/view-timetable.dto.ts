import { IsOptional, IsUUID, IsEnum } from 'class-validator';
import { Type } from 'class-transformer';
import { DayOfWeek } from '@prisma/client';
import { PaginationDto } from '../../common/utils/pagination.dto';

export class ViewTimetableDto extends PaginationDto {
  @IsOptional()
  @IsUUID()
  @Type(() => String)
  classId?: string;

  @IsOptional()
  @IsUUID()
  @Type(() => String)
  teacherId?: string;

  @IsOptional()
  @IsEnum(DayOfWeek)
  day?: DayOfWeek;
}
