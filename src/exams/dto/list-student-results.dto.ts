import { IsOptional, IsString } from 'class-validator';
import { PaginationDto } from '../../common/utils/pagination.dto';

export class ListStudentResultsDto extends PaginationDto {
  @IsOptional()
  @IsString()
  academicYearId?: string;
}
