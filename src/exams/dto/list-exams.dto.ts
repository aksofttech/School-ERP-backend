import { IsOptional, IsString } from 'class-validator';
import { PaginationDto } from '../../common/utils/pagination.dto';

export class ListExamsDto extends PaginationDto {
  @IsOptional()
  @IsString()
  classId?: string;

  @IsOptional()
  @IsString()
  status?: string;
}
