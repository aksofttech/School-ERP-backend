import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  Min,
  ValidateNested,
} from 'class-validator';

export class BulkImportEntityQueryDto {
  @IsIn(['students', 'teachers'], {
    message: 'entity must be either students or teachers',
  })
  entity: 'students' | 'teachers';
}

export class BulkImportRowInputDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  rowNumber?: number;

  @IsObject()
  data: Record<string, any>;
}

export class ValidateBulkRowsDto {
  @IsIn(['students', 'teachers'], {
    message: 'entity must be either students or teachers',
  })
  entity: 'students' | 'teachers';

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BulkImportRowInputDto)
  rows: BulkImportRowInputDto[];
}

export class CommitBulkImportDto extends ValidateBulkRowsDto {
  @IsOptional()
  @IsBoolean()
  skipInvalid?: boolean;
}
