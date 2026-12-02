import { IsOptional, IsString } from 'class-validator';
import { PaginationDto } from '../../../common/utils/pagination.dto';

export class ListAnnouncementsDto extends PaginationDto {
  @IsOptional()
  @IsString()
  classId?: string;

  @IsOptional()
  @IsString()
  allSchool?: string;
}
