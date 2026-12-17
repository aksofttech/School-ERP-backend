import { ConfigService } from '@nestjs/config';
import type { RedisOptions } from 'ioredis';

export function parseRedisUrl(rawUrl: string): RedisOptions {
  const parsed = new URL(rawUrl.trim());
  const isTls = parsed.protocol === 'rediss:';
  const dbSegment = parsed.pathname?.replace(/^\//, '');
  const parsedDb = dbSegment ? Number(dbSegment) : 0;

  return {
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 6379,
    ...(parsed.username
      ? { username: decodeURIComponent(parsed.username) }
      : {}),
    ...(parsed.password
      ? { password: decodeURIComponent(parsed.password) }
      : {}),
    db: Number.isFinite(parsedDb) ? parsedDb : 0,
    ...(isTls ? { tls: { servername: parsed.hostname } } : {}),
  };
}

export function resolveRedisOptions(configService: ConfigService): RedisOptions {
  const redisUrl = configService.get<string>('REDIS_URL')?.trim();
  if (redisUrl) {
    return parseRedisUrl(redisUrl);
  }

  const host = configService.get<string>('REDIS_HOST') || '127.0.0.1';
  const port = Number(configService.get('REDIS_PORT')) || 6379;
  const password = configService.get<string>('REDIS_PASSWORD') || undefined;
  const db = Number(configService.get('REDIS_DB')) || 0;
  const useTls =
    configService.get<string>('REDIS_TLS') === 'true' ||
    host.endsWith('.upstash.io');

  return {
    host,
    port,
    ...(password ? { password } : {}),
    db,
    ...(useTls ? { tls: { servername: host } } : {}),
  };
}
