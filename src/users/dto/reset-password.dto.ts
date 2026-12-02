import { IsNotEmpty, IsString, MinLength } from 'class-validator';
import { IsStrongPasswordPolicy } from '../../common/utils/password-policy';

export class ResetPasswordDto {
  @IsString()
  @IsNotEmpty()
  @MinLength(8, { message: 'Password must be at least 8 characters long' })
  @IsStrongPasswordPolicy()
  newPassword: string;
}
