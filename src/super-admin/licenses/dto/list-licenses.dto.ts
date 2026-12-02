import { IsOptional, IsString } from 'class-validator';
import { PaginationDto } from '../../../common/utils/pagination.dto';

export class ListLicensesDto extends PaginationDto {
  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsString()
  plan?: string;
}
