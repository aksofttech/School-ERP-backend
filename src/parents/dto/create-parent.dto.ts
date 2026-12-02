import {
  IsNotEmpty,
  IsString,
  IsEmail,
  IsUUID,
  IsOptional,
  MinLength,
  IsArray,
  Matches,
} from 'class-validator';
import { IsStrongPasswordPolicy } from '../../common/utils/password-policy';

export class CreateParentDto {
  // User fields
  @IsEmail()
  @IsNotEmpty()
  email: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(8, { message: 'Password must be at least 8 characters long' })
  @IsStrongPasswordPolicy()
  password: string;

  @IsString()
  @IsNotEmpty()
  firstName: string;

  @IsString()
  @IsNotEmpty()
  lastName: string;

  @IsString()
  @IsOptional()
  phone?: string;

  // Sensitive KYC & Bank details (encrypted at rest with AES-256-GCM)
  @IsString()
  @IsOptional()
  @Matches(/^\d{12}$/, { message: 'Aadhar number must be exactly 12 digits' })
  aadharNumber?: string;

  @IsString()
  @IsOptional()
  @Matches(/^\d{9,18}$/, { message: 'Bank account number must be 9 to 18 digits' })
  bankAccountNumber?: string;

  @IsString()
  @IsOptional()
  @Matches(/^[A-Za-z]{4}0[A-Za-z0-9]{6}$/, { message: 'Invalid IFSC code format' })
  bankIfsc?: string;

  @IsString()
  @IsOptional()
  bankAccountHolder?: string;

  // Student mapping (optional - can be added later)
  @IsArray()
  @IsUUID(undefined, { each: true })
  @IsOptional()
  studentIds?: string[];
}
