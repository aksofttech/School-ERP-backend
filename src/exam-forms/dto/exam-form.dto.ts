import { Transform, Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';

export class SubmitExamFormDto {
  @IsUUID()
  @IsNotEmpty()
  studentId: string;

  @IsUUID()
  @IsNotEmpty()
  examId: string;

  @IsArray()
  @ArrayMinSize(1)
  @IsString({ each: true })
  subjects: string[];

  @IsOptional()
  @IsString()
  photoUrl?: string;

  @IsOptional()
  @IsString()
  bloodGroup?: string;

  @IsOptional()
  @IsString()
  emergencyPhone?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(50000)
  examFeeAmount?: number;

  @IsOptional()
  @IsString()
  timeSlot?: string;
}

export class PayExamFormDto {
  @IsOptional()
  @IsIn(['UPI', 'Card', 'NetBanking', 'Cash', 'Razorpay Test', 'Stripe Test'])
  paymentMethod?: string = 'Razorpay Test';

  @IsOptional()
  @IsString()
  transactionRef?: string;
}

export class ApproveExamFormDto {
  @IsOptional()
  @IsString()
  roomNumber?: string;

  @IsOptional()
  @Type(() => Boolean)
  @IsBoolean()
  autoAssignRoom?: boolean = true;

  @IsOptional()
  @IsString()
  timeSlot?: string;

  @IsOptional()
  @IsString()
  remarks?: string;
}

export class RejectExamFormDto {
  @IsString()
  @IsNotEmpty()
  remarks: string;
}

export class SaveExamRoomDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  capacity: number;

  @IsOptional()
  @IsString()
  building?: string;
}

export class UpdateStudentCardMetaDto {
  @IsOptional()
  @IsString()
  bloodGroup?: string;

  @IsOptional()
  @IsString()
  emergencyPhone?: string;

  @IsOptional()
  @IsString()
  parentName?: string;
}

export class BulkAdmitCardsDto {
  @IsOptional()
  @Transform(({ value }) => (value === '' || value === 'ALL' ? undefined : value))
  @IsUUID()
  sectionId?: string;

  @IsOptional()
  @Transform(({ value }) => (value === '' ? undefined : value))
  @IsUUID()
  examId?: string;

  @IsOptional()
  @IsString()
  roomNumber?: string;

  @IsOptional()
  @Type(() => Boolean)
  @IsBoolean()
  autoAssignRooms?: boolean = true;

  @IsOptional()
  @IsString()
  timeSlot?: string;
}
