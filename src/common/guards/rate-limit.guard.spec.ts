import { ExecutionContext, HttpException, HttpStatus } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RateLimitGuard } from './rate-limit.guard';

function createHttpContext(ip = '127.0.0.1', email = 'admin@school.edu') {
  const headers: Record<string, string> = {};
  const response = {
    setHeader: jest.fn((k: string, v: string) => {
      headers[k] = v;
    }),
  };
  const request = {
    ip,
    headers: {},
    body: { email },
  };
  const ctx = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  } as unknown as ExecutionContext;

  return { ctx, headers };
}

describe('RateLimitGuard', () => {
  it('allows up to 5 login attempts per minute and blocks the 6th with HTTP 429', async () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue({
        limit: 5,
        windowMs: 60_000,
        keyPrefix: 'auth-login',
      }),
    } as unknown as Reflector;

    const guard = new RateLimitGuard(reflector);
    const { ctx, headers } = createHttpContext('10.0.0.1', 'teacher@school.edu');

    for (let i = 1; i <= 5; i++) {
      await expect(guard.canActivate(ctx)).resolves.toBe(true);
      expect(headers['X-RateLimit-Limit']).toBe('5');
      expect(headers['X-RateLimit-Remaining']).toBe(String(5 - i));
    }

    try {
      await guard.canActivate(ctx);
      fail('Expected 6th attempt to throw HTTP 429');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpException);
      expect((err as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(headers['Retry-After']).toBeDefined();
    }
  });

  it('tracks separate limits independently per IP/email key', async () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue({
        limit: 2,
        windowMs: 60_000,
        keyPrefix: 'auth-login',
      }),
    } as unknown as Reflector;

    const guard = new RateLimitGuard(reflector);
    const userA = createHttpContext('10.0.0.2', 'a@school.edu');
    const userB = createHttpContext('10.0.0.2', 'b@school.edu');

    await expect(guard.canActivate(userA.ctx)).resolves.toBe(true);
    await expect(guard.canActivate(userA.ctx)).resolves.toBe(true);
    await expect(guard.canActivate(userA.ctx)).rejects.toThrow(HttpException);

    // User B still has full quota
    await expect(guard.canActivate(userB.ctx)).resolves.toBe(true);
  });
});
