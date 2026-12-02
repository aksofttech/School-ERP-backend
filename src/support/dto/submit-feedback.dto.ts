import { IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class SubmitFeedbackDto {
  @IsString()
  @IsIn(['BUG', 'FEATURE', 'UX', 'SUPPORT', 'GENERAL'])
  @IsOptional()
  category?: string;

  @IsInt()
  @Min(1)
  @Max(5)
  @IsOptional()
  rating?: number;

  @IsString()
  @IsNotEmpty({ message: 'Please enter your feedback message' })
  @MaxLength(2000)
  message: string;

  @IsString()
  @IsOptional()
  @MaxLength(300)
  pageUrl?: string;
}
