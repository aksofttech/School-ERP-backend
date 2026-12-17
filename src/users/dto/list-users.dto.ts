import { IsBoolean, IsEnum, IsOptional, IsString, IsUUID } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { Role } from '../../common/enums';
import { PaginationDto } from '../../common/utils/pagination.dto';

export class ListUsersDto extends PaginationDto {
  @IsOptional()
  @IsEnum(Role)
  @Type(() => String)
  role?: Role;

  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  staffOnly?: boolean;

  @IsOptional()
  @IsUUID()
  schoolId?: string;

  @IsOptional()
  @IsString()
  search?: string;
}
