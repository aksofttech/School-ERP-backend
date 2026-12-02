import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  Optional,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RedisCacheService } from '../cache/redis-cache.service';

export const RATE_LIMIT_META_KEY = 'rate_limit_config';

export interface RateLimitOptions {
  limit: number;
  windowMs: number;
  keyPrefix?: string;
}

export const RateLimit = (options: RateLimitOptions) =>
  SetMetadata(RATE_LIMIT_META_KEY, options);

@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly fallbackBuckets = new Map<
    string,
    { count: number; expiresAt: number }
  >();

  constructor(
    private readonly reflector: Reflector,
    @Optional() private readonly cacheService?: RedisCacheService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const options =
      this.reflector.getAllAndOverride<RateLimitOptions>(RATE_LIMIT_META_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) || {
        limit: 5,
        windowMs: 60_000,
        keyPrefix: 'rate-limit',
      };

    const http = context.switchToHttp();
    const req = http.getRequest();
    const res = http.getResponse();

    const forwarded = req?.headers?.['x-forwarded-for'];
    const clientIp =
      (Array.isArray(forwarded)
        ? forwarded[0]
        : typeof forwarded === 'string'
          ? forwarded.split(',')[0].trim()
          : '') ||
      req?.ip ||
      req?.socket?.remoteAddress ||
      'unknown-ip';

    const identifier = req?.body?.email
      ? `${clientIp}:${String(req.body.email).trim().toLowerCase()}`
      : clientIp;

    const key = `rl:${options.keyPrefix || 'default'}:${identifier}`;

    const { count, resetInSeconds } = this.cacheService
      ? await this.cacheService.consumeRateLimit(key, options.windowMs)
      : this.consumeLocalMemory(key, options.windowMs);

    const remaining = Math.max(0, options.limit - count);
    if (res && typeof res.setHeader === 'function') {
      res.setHeader('X-RateLimit-Limit', String(options.limit));
      res.setHeader('X-RateLimit-Remaining', String(remaining));
      res.setHeader('X-RateLimit-Reset', String(resetInSeconds));
    }

    if (count > options.limit) {
      if (res && typeof res.setHeader === 'function') {
        res.setHeader('Retry-After', String(resetInSeconds));
      }
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          message: `Too many requests. Please wait ${resetInSeconds} seconds before trying again.`,
          retryAfter: resetInSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    return true;
  }

  private consumeLocalMemory(
    key: string,
    windowMs: number,
  ): { count: number; resetInSeconds: number } {
    const now = Date.now();
    const safeWindow = Math.max(windowMs, 1000);
    const existing = this.fallbackBuckets.get(key);
    if (!existing || now >= existing.expiresAt) {
      this.fallbackBuckets.set(key, { count: 1, expiresAt: now + safeWindow });
      return { count: 1, resetInSeconds: Math.ceil(safeWindow / 1000) };
    }
    existing.count += 1;
    const remainingMs = Math.max(1000, existing.expiresAt - now);
    return {
      count: existing.count,
      resetInSeconds: Math.ceil(remainingMs / 1000),
    };
  }
}
