/// <reference types="jest" />
import { INestApplication, Module, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { AppController } from '../src/app.controller';
import { AuthController } from '../src/auth/auth.controller';
import { AuthService } from '../src/auth/auth.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisCacheService } from '../src/common/cache/redis-cache.service';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';

describe('App & Security Integration Flows (e2e)', () => {
  let app: INestApplication;

  const prismaStub = {
    ping: jest.fn().mockResolvedValue({
      connected: true,
      latencyMs: 5,
      readReplicaConfigured: false,
    }),
    user: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    systemLog: {
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({ id: 'log-1' }),
    },
  };

  const configStub = {
    get: jest.fn((key: string) => {
      const map: Record<string, string> = {
        'auth.jwtSecret': 'e2e-access-secret',
        'auth.jwtExpiresIn': '15m',
        'auth.refreshSecret': 'e2e-refresh-secret',
        'auth.refreshExpiresIn': '7d',
        REDIS_TTL: '600',
      };
      return map[key];
    }),
  };

  @Module({
    controllers: [AppController, AuthController],
    providers: [
      AuthService,
      JwtService,
      { provide: ConfigService, useValue: configStub },
      { provide: PrismaService, useValue: prismaStub },
      RedisCacheService,
    ],
  })
  class IntegrationTestModule {}

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [IntegrationTestModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET / returns API heartbeat', () => {
    return request(app.getHttpServer())
      .get('/')
      .expect(200)
      .expect((res) => {
        expect(res.body).toEqual(
          expect.objectContaining({
            status: 'success',
            message: 'School ERP API is running',
            version: '1.0.0',
          }),
        );
      });
  });

  it('GET /health reports database, cache, and memory status for monitoring', () => {
    return request(app.getHttpServer())
      .get('/health')
      .expect(200)
      .expect((res) => {
        expect(res.body.status).toBe('ok');
        expect(res.body.database.connected).toBe(true);
        expect(res.body.memory.heapUsedMB).toBeGreaterThanOrEqual(0);
      });
  });

  it('POST /auth/register rejects weak password via @IsStrongPasswordPolicy DTO validation', () => {
    return request(app.getHttpServer())
      .post('/auth/register')
      .send({
        email: 'weak@school.edu',
        password: 'password123',
        firstName: 'Test',
        lastName: 'Student',
      })
      .expect(400);
  });

  it('POST /auth/login enforces 5 attempts/minute rate limit and returns HTTP 429 on 6th try', async () => {
    const hash = await bcrypt.hash('ValidPass@1', 4);
    prismaStub.user.findUnique.mockResolvedValue({
      id: 'user-e2e-1',
      email: 'ratelimit@school.edu',
      password: hash,
      firstName: 'Riya',
      lastName: 'Verma',
      role: 'TEACHER',
      schoolId: 'school-1',
      isActive: true,
    });

    const server = app.getHttpServer();
    for (let i = 0; i < 5; i++) {
      await request(server)
        .post('/auth/login')
        .send({ email: 'ratelimit@school.edu', password: 'WrongPassword!1' })
        .expect(401);
    }

    const blocked = await request(server)
      .post('/auth/login')
      .send({ email: 'ratelimit@school.edu', password: 'WrongPassword!1' })
      .expect(429);

    expect(blocked.body.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
  });

  it('POST /auth/login pairs SameSite=None with Secure=true on HTTPS and uses SameSite=Lax on HTTP', async () => {
    const hash = await bcrypt.hash('ValidPass@1', 4);
    prismaStub.user.findUnique.mockResolvedValue({
      id: 'user-e2e-cookie',
      email: 'cookies@school.edu',
      password: hash,
      firstName: 'Aarav',
      lastName: 'Sharma',
      role: 'SCHOOL_ADMIN',
      schoolId: 'school-1',
      isActive: true,
    });

    const server = app.getHttpServer();

    const httpsRes = await request(server)
      .post('/auth/login')
      .set('x-forwarded-proto', 'https')
      .send({ email: 'cookies@school.edu', password: 'ValidPass@1' })
      .expect(200);

    const httpsCookies: string[] = httpsRes.headers['set-cookie'] as any;
    expect(httpsCookies.some((c) => /token=/.test(c) && /HttpOnly/i.test(c) && /SameSite=None/i.test(c) && /Secure/i.test(c))).toBe(true);
    expect(httpsCookies.some((c) => /refresh_token=/.test(c) && /HttpOnly/i.test(c) && /SameSite=None/i.test(c) && /Secure/i.test(c))).toBe(true);

    const httpRes = await request(server)
      .post('/auth/login')
      .send({ email: 'cookies@school.edu', password: 'ValidPass@1' })
      .expect(200);

    const httpCookies: string[] = httpRes.headers['set-cookie'] as any;
    expect(httpCookies.some((c) => /token=/.test(c) && /HttpOnly/i.test(c) && /SameSite=Lax/i.test(c))).toBe(true);
    expect(httpCookies.every((c) => !/SameSite=None/i.test(c))).toBe(true);
  });
});
