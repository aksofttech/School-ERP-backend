import { IsEmail, IsNotEmpty, IsString, MinLength } from 'class-validator';
import { IsStrongPasswordPolicy } from '../../common/utils/password-policy';

export class RegisterDto {
  @IsEmail()
  @IsNotEmpty()
  email: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(8)
  @IsStrongPasswordPolicy()
  password: string;

  @IsString()
  @IsNotEmpty()
  firstName: string;

  @IsString()
  @IsNotEmpty()
  lastName: string;
}
