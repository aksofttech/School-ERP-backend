import { IsEmail, IsNotEmpty, IsObject, IsOptional, IsString } from 'class-validator';

export class UpdateSettingsBodyDto {
  @IsOptional()
  @IsString()
  id?: string;

  @IsOptional()
  @IsString()
  institutionName?: string;

  @IsOptional()
  @IsString()
  schoolCode?: string;

  @IsOptional()
  @IsString()
  address?: string;

  @IsOptional()
  @IsEmail({}, { message: 'Please provide a valid contact email address' })
  contactEmail?: string;

  @IsOptional()
  @IsString()
  phone?: string;

  @IsOptional()
  @IsString()
  accreditationNo?: string;

  @IsOptional()
  @IsString()
  currency?: string;

  @IsOptional()
  @IsString()
  currencySymbol?: string;

  @IsOptional()
  @IsString()
  academicYear?: string;

  @IsOptional()
  @IsString()
  board?: string;

  @IsOptional()
  @IsObject()
  general?: any;

  @IsOptional()
  @IsObject()
  onboarding?: any;

  @IsOptional()
  @IsObject()
  security?: any;

  @IsOptional()
  @IsObject()
  smtp?: any;

  @IsOptional()
  @IsObject()
  notifications?: any;
}

export class SendTestEmailDto {
  @IsEmail({}, { message: 'Please provide a valid recipient email address' })
  @IsNotEmpty()
  email: string;
}

export class PatchSettingBodyDto {
  @IsOptional()
  @IsString()
  value?: string;

  @IsOptional()
  data?: any;
}
