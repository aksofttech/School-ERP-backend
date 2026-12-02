import { IsOptional, IsString } from 'class-validator';
import { PaginationDto } from '../../common/utils/pagination.dto';

export class ListPayrollDto extends PaginationDto {
  @IsOptional()
  @IsString()
  month?: string;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsString()
  search?: string;
}
