import { Type } from 'class-transformer';
import { IsOptional, IsInt, Min, Max, IsString } from 'class-validator';

export const MAX_PAGE_LIMIT = 50;
export const DEFAULT_PAGE_LIMIT = 10;

export class PaginationDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE_LIMIT, {
    message: `limit must not exceed ${MAX_PAGE_LIMIT} items per page`,
  })
  limit?: number = DEFAULT_PAGE_LIMIT;

  @IsOptional()
  @IsString()
  sortBy?: string;

  @IsOptional()
  @IsString()
  sortOrder?: 'asc' | 'desc' = 'asc';
}

export function normalizePagination(
  dto?: { page?: number | string; limit?: number | string },
  defaultLimit: number = DEFAULT_PAGE_LIMIT,
): { page: number; limit: number; skip: number } {
  const rawPage = Number(dto?.page);
  const rawLimit = Number(dto?.limit);
  const safeDefault = Math.min(Math.max(defaultLimit, 1), MAX_PAGE_LIMIT);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
  const limit =
    Number.isFinite(rawLimit) && rawLimit >= 1
      ? Math.min(Math.floor(rawLimit), MAX_PAGE_LIMIT)
      : safeDefault;

  return {
    page,
    limit,
    skip: (page - 1) * limit,
  };
}

export interface PaginationMeta {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface PaginatedResult<T> {
  data: T[];
  meta: PaginationMeta;
  note?: string;
}
