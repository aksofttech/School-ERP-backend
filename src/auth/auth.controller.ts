import {
  Controller,
  Post,
  Body,
  UseGuards,
  Get,
  Patch,
  Request,
  Res,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { Response } from 'express';
import { AuthService } from './auth.service';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import {
  UpdateProfileDto,
  ForgotPasswordDto,
  AuthResetPasswordDto,
  VerifyOtpDto,
  ChangePasswordDto,
} from './dto/auth-actions.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RateLimit, RateLimitGuard } from '../common/guards/rate-limit.guard';

const isProductionCookie =
  process.env.NODE_ENV === 'production' || process.env.COOKIE_SECURE === 'true';

const ACCESS_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: isProductionCookie,
  sameSite: (isProductionCookie ? 'none' : 'lax') as 'none' | 'lax',
  maxAge: 30 * 60 * 1000, // 30 minutes max-age matching 15-30m access token window
};

const REFRESH_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: isProductionCookie,
  sameSite: (isProductionCookie ? 'none' : 'lax') as 'none' | 'lax',
  maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
};

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('register')
  @UseGuards(RateLimitGuard)
  @RateLimit({ limit: 5, windowMs: 60_000, keyPrefix: 'auth-register' })
  async register(@Body() registerDto: RegisterDto) {
    return this.authService.register(registerDto);
  }

  /**
   * Login: Rate-limited (5 attempts / minute), sets short-lived access cookie (30m / 15m JWT)
   * and 7-day HTTP-Only refresh cookie without exposing raw tokens in response body.
   */
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RateLimitGuard)
  @RateLimit({ limit: 5, windowMs: 60_000, keyPrefix: 'auth-login' })
  async login(
    @Body() loginDto: LoginDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.authService.login(loginDto);

    res.cookie('token', result.access_token, ACCESS_COOKIE_OPTIONS);
    res.cookie('refresh_token', result.refresh_token, REFRESH_COOKIE_OPTIONS);

    return {
      message: 'Login successful',
      user: result.user,
    };
  }

  /**
   * Logout: Revokes refresh token hash and clears both HTTP-Only auth cookies.
   */
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  async logout(@Request() req, @Res({ passthrough: true }) res: Response) {
    if (req?.user?.userId) {
      await this.authService.logout(req.user.userId);
    }
    const clearOpts = {
      httpOnly: true,
      secure: isProductionCookie,
      sameSite: (isProductionCookie ? 'none' : 'lax') as 'none' | 'lax',
    };
    res.clearCookie('token', clearOpts);
    res.clearCookie('refresh_token', clearOpts);
    return { message: 'Logged out successfully' };
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(@Request() req, @Res({ passthrough: true }) res: Response) {
    const token =
      req.cookies?.['refresh_token'] ||
      req.body?.refreshToken ||
      req.body?.refresh_token ||
      req.cookies?.['token'];
    const tokens = await this.authService.refreshToken(token);
    res.cookie('token', tokens.access_token, ACCESS_COOKIE_OPTIONS);
    res.cookie('refresh_token', tokens.refresh_token, REFRESH_COOKIE_OPTIONS);
    return { message: 'Session refreshed successfully' };
  }

  @Get('profile')
  @UseGuards(JwtAuthGuard)
  async getProfile(@Request() req) {
    return this.authService.getProfile(req.user);
  }

  @Patch('profile')
  @UseGuards(JwtAuthGuard)
  async updateProfile(@Request() req, @Body() body: UpdateProfileDto) {
    return this.authService.updateProfile(req.user.userId, body);
  }

  @Post('forgot-password')
  @UseGuards(RateLimitGuard)
  @RateLimit({ limit: 5, windowMs: 60_000, keyPrefix: 'auth-forgot' })
  async forgotPassword(@Body() body: ForgotPasswordDto) {
    return this.authService.forgotPassword(body.email);
  }

  @Post('reset-password')
  @UseGuards(RateLimitGuard)
  @RateLimit({ limit: 5, windowMs: 60_000, keyPrefix: 'auth-reset' })
  async resetPassword(@Body() body: AuthResetPasswordDto) {
    return this.authService.resetPassword(body);
  }

  @Post('verify-otp')
  async verifyOTP(@Body() body: VerifyOtpDto) {
    return this.authService.verifyOTP(body.otp);
  }

  @Post('change-password')
  @UseGuards(JwtAuthGuard)
  async changePassword(@Request() req, @Body() body: ChangePasswordDto) {
    return this.authService.changePassword(req.user.userId, body);
  }
}
