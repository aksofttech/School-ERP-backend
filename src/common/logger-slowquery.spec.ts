import { ConfigService } from '@nestjs/config';
import {
  AppLogger,
  redactSensitiveMetadata,
  resolveConfiguredLogLevel,
} from './logger';
import { PrismaService } from '../prisma/prisma.service';
import { AppController } from '../app.controller';

describe('Structured Logging, Slow Queries & Health Monitoring', () => {
  it('enforces INFO+ log level in production and DEBUG in development', () => {
    expect(resolveConfiguredLogLevel('production', undefined)).toBe('info');
    expect(resolveConfiguredLogLevel('development', undefined)).toBe('debug');
    expect(resolveConfiguredLogLevel('production', 'warn')).toBe('warn');

    const logger = new AppLogger('TestCtx');
    expect(logger.getConfiguredLevel()).toBeDefined();
  });

  it('redacts sensitive credentials and PII from structured log metadata', () => {
    const sanitized = redactSensitiveMetadata({
      email: 'parent@school.edu',
      password: 'Secret@123',
      aadharNumber: '123456789012',
      nested: {
        bankAccountNumber: '987654321098',
        refreshToken: 'jwt-refresh-token',
      },
    }) as any;

    expect(sanitized.email).toBe('parent@school.edu');
    expect(sanitized.password).toBe('[REDACTED]');
    expect(sanitized.aadharNumber).toBe('[REDACTED]');
    expect(sanitized.nested.bankAccountNumber).toBe('[REDACTED]');
    expect(sanitized.nested.refreshToken).toBe('[REDACTED]');
  });

  it('flags slow database queries >= 1000ms as warnings', () => {
    const configService = {
      get: jest.fn((key: string) =>
        key === 'SLOW_QUERY_THRESHOLD_MS' ? 1000 : undefined,
      ),
    } as unknown as ConfigService;

    const prismaService = new PrismaService(configService);
    const warnSpy = jest
      .spyOn((prismaService as any).logger, 'warn')
      .mockImplementation(() => {});

    expect(
      prismaService.handleQueryEvent({ query: 'SELECT 1', duration: 15 }),
    ).toBe(false);
    expect(warnSpy).not.toHaveBeenCalled();

    expect(
      prismaService.handleQueryEvent({
        query: 'SELECT * FROM "Student" WHERE "schoolId" = $1',
        duration: 1320,
      }),
    ).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(
      'Slow database query detected',
      expect.objectContaining({
        slowQuery: true,
        durationMs: 1320,
      }),
    );
  });

  it('returns detailed uptime health payload and 503 when DB is unreachable', async () => {
    const healthyPrisma = {
      ping: jest.fn().mockResolvedValue({
        connected: true,
        latencyMs: 8,
        readReplicaConfigured: false,
      }),
    } as any;
    const unhealthyPrisma = {
      ping: jest.fn().mockResolvedValue({
        connected: false,
        latencyMs: 1500,
        readReplicaConfigured: false,
      }),
    } as any;
    const cacheMock = {
      getConnectionStatus: jest.fn().mockReturnValue({
        connected: false,
        backend: 'memory',
      }),
    } as any;

    const healthyRes = { status: jest.fn() } as any;
    const okController = new AppController(healthyPrisma, cacheMock);
    const okBody = await okController.getHealth(healthyRes);
    expect(okBody.status).toBe('ok');
    expect(okBody.database.connected).toBe(true);
    expect(healthyRes.status).not.toHaveBeenCalled();

    const downRes = { status: jest.fn() } as any;
    const downController = new AppController(unhealthyPrisma, cacheMock);
    const downBody = await downController.getHealth(downRes);
    expect(downBody.status).toBe('degraded');
    expect(downRes.status).toHaveBeenCalledWith(503);
  });
});
