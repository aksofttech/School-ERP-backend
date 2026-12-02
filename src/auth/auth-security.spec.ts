import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { AuthService } from './auth.service';

describe('AuthService Security Hardening', () => {
  const jwtService = new JwtService({});

  const createConfigMock = () =>
    ({
      get: jest.fn((key: string) => {
        const map: Record<string, string> = {
          'auth.jwtSecret': 'test-access-secret',
          'auth.jwtExpiresIn': '15m',
          'auth.refreshSecret': 'test-refresh-secret',
          'auth.refreshExpiresIn': '7d',
          JWT_SECRET: 'test-access-secret',
          JWT_REFRESH_SECRET: 'test-refresh-secret',
        };
        return map[key];
      }),
    }) as unknown as ConfigService;

  it('signs access token with 15m TTL and refresh token with 7d TTL on login', async () => {
    const passwordHash = await bcrypt.hash('StrongPass@1', 4);
    const prismaMock = {
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'u-1',
          email: 'admin@school.edu',
          password: passwordHash,
          firstName: 'Aarav',
          lastName: 'Admin',
          role: 'SCHOOL_ADMIN',
          schoolId: 'school-1',
          isActive: true,
        }),
        update: jest.fn().mockResolvedValue({}),
      },
    } as any;

    const service = new AuthService(jwtService, createConfigMock(), prismaMock);
    const res = await service.login({
      email: 'admin@school.edu',
      password: 'StrongPass@1',
    });

    const decodedAccess: any = jwtService.verify(res.access_token, {
      secret: 'test-access-secret',
    });
    const decodedRefresh: any = jwtService.verify(res.refresh_token, {
      secret: 'test-refresh-secret',
    });

    expect(decodedAccess.exp - decodedAccess.iat).toBe(15 * 60);
    expect(decodedRefresh.exp - decodedRefresh.iat).toBe(7 * 24 * 60 * 60);
    expect(prismaMock.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'u-1' },
      }),
    );
  });

  it('rotates tokens on valid refreshToken and rejects revoked tokens', async () => {
    const issuedRefresh = jwtService.sign(
      {
        sub: 'u-1',
        email: 'admin@school.edu',
        role: 'SCHOOL_ADMIN',
        schoolId: 'school-1',
        jti: 'session-1',
      },
      { secret: 'test-refresh-secret', expiresIn: '7d' },
    );
    const issuedDigest = crypto
      .createHash('sha256')
      .update(issuedRefresh)
      .digest('hex');
    const storedHash = await bcrypt.hash(issuedDigest, 4);

    const prismaMock = {
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'u-1',
          email: 'admin@school.edu',
          role: 'SCHOOL_ADMIN',
          schoolId: 'school-1',
          isActive: true,
          refreshToken: storedHash,
        }),
        update: jest.fn().mockResolvedValue({}),
      },
    } as any;

    const service = new AuthService(jwtService, createConfigMock(), prismaMock);
    const refreshed = await service.refreshToken(issuedRefresh);
    expect(refreshed.access_token).toBeDefined();
    expect(refreshed.refresh_token).toBeDefined();
    expect(refreshed.refresh_token).not.toBe(issuedRefresh);

    // Tampered / previously revoked token must fail
    const otherRefresh = jwtService.sign(
      {
        sub: 'u-1',
        email: 'admin@school.edu',
        role: 'SCHOOL_ADMIN',
        schoolId: 'school-1',
        jti: 'revoked-session-0',
      },
      { secret: 'test-refresh-secret', expiresIn: '7d' },
    );
    await expect(service.refreshToken(otherRefresh)).rejects.toThrow(
      UnauthorizedException,
    );

    // Logged-out user with cleared refreshToken in DB must also fail
    prismaMock.user.findUnique.mockResolvedValueOnce({
      id: 'u-1',
      email: 'admin@school.edu',
      role: 'SCHOOL_ADMIN',
      schoolId: 'school-1',
      isActive: true,
      refreshToken: null,
    });
    await expect(service.refreshToken(issuedRefresh)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('blocks weak passwords and password reuse from last 5 passwords in changePassword', async () => {
    const currentHash = await bcrypt.hash('CurrentPass@1', 4);
    const olderHash = await bcrypt.hash('OlderPass@2', 4);

    const prismaMock = {
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'u-1',
          password: currentHash,
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      systemLog: {
        findMany: jest.fn().mockResolvedValue([
          { message: currentHash },
          { message: olderHash },
        ]),
        create: jest.fn().mockResolvedValue({ id: 'log-1' }),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({}),
      },
    } as any;

    const service = new AuthService(jwtService, createConfigMock(), prismaMock);

    // Weak password rejected
    await expect(
      service.changePassword('u-1', {
        currentPassword: 'CurrentPass@1',
        newPassword: 'weak',
      }),
    ).rejects.toThrow(BadRequestException);

    // Previous password reuse rejected
    await expect(
      service.changePassword('u-1', {
        currentPassword: 'CurrentPass@1',
        newPassword: 'OlderPass@2',
      }),
    ).rejects.toThrow(BadRequestException);

    // Brand new compliant password succeeds and records history
    const ok = await service.changePassword('u-1', {
      currentPassword: 'CurrentPass@1',
      newPassword: 'BrandNewPass@99',
    });
    expect(ok.message).toContain('Password changed successfully');
    expect(prismaMock.systemLog.create).toHaveBeenCalled();
  });
});
