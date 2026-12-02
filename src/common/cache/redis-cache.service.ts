import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

/**
 * Standard cache TTL presets (in seconds) within the 5-15 minute target window.
 */
export const CACHE_TTL = {
  DASHBOARD_SECONDS: 300, // 5 minutes
  LIST_SECONDS: 600, // 10 minutes
  SETTINGS_SECONDS: 900, // 15 minutes
} as const;

interface MemoryCacheEntry {
  value: string;
  expiresAt: number;
}

@Injectable()
export class RedisCacheService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisCacheService.name);
  private client: Redis | null = null;
  private isRedisConnected = false;
  private readonly memoryFallback = new Map<string, MemoryCacheEntry>();
  private readonly rateLimitMemory = new Map<string, { count: number; expiresAt: number }>();
  private readonly maxMemoryEntries = 500;
  private readonly defaultTtlSeconds: number;

  constructor(private readonly configService: ConfigService) {
    const configuredTtl = Number(this.configService.get('REDIS_TTL')) || CACHE_TTL.LIST_SECONDS;
    // Clamp default TTL to 5-15 minutes when reasonable, or fallback to 10m
    this.defaultTtlSeconds = Math.min(Math.max(configuredTtl, 300), 900);
  }

  async onModuleInit(): Promise<void> {
    if (process.env.NODE_ENV === 'test' || process.env.DISABLE_REDIS === 'true') {
      return;
    }

    const host = this.configService.get<string>('REDIS_HOST') || '127.0.0.1';
    const port = Number(this.configService.get('REDIS_PORT')) || 6379;
    const password = this.configService.get<string>('REDIS_PASSWORD') || undefined;
    const db = Number(this.configService.get('REDIS_DB')) || 0;

    try {
      this.client = new Redis({
        host,
        port,
        password: password || undefined,
        db,
        lazyConnect: true,
        connectTimeout: 1500,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
        retryStrategy: (times) => (times <= 2 ? 1000 : null),
      });

      this.client.on('ready', () => {
        this.isRedisConnected = true;
        this.logger.log(`Connected to Redis cache (${host}:${port}, db ${db})`);
      });

      this.client.on('close', () => {
        this.isRedisConnected = false;
      });

      this.client.on('error', (err) => {
        if (this.isRedisConnected) {
          this.logger.warn(`Redis connection error: ${err.message}. Falling back to memory cache.`);
        }
        this.isRedisConnected = false;
      });

      await this.client.connect();
    } catch (err: any) {
      this.logger.warn(
        `Redis unavailable (${host}:${port}): ${err?.message || 'connection skipped'}. Using in-memory TTL fallback.`,
      );
      this.isRedisConnected = false;
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.client) {
      try {
        await this.client.quit();
      } catch {
        this.client.disconnect();
      }
      this.client = null;
      this.isRedisConnected = false;
    }
    this.memoryFallback.clear();
  }

  private clampTtl(ttlSeconds?: number): number {
    const raw = ttlSeconds ?? this.defaultTtlSeconds;
    return Math.min(Math.max(Math.round(raw), 60), 900);
  }

  private getFromMemory(key: string): string | null {
    const entry = this.memoryFallback.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.memoryFallback.delete(key);
      return null;
    }
    return entry.value;
  }

  private setInMemory(key: string, serialized: string, ttlSeconds: number): void {
    if (this.memoryFallback.size >= this.maxMemoryEntries && !this.memoryFallback.has(key)) {
      const oldestKey = this.memoryFallback.keys().next().value;
      if (oldestKey !== undefined) {
        this.memoryFallback.delete(oldestKey);
      }
    }
    this.memoryFallback.set(key, {
      value: serialized,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }

  async get<T>(key: string): Promise<T | null> {
    try {
      if (this.client && this.isRedisConnected) {
        const raw = await this.client.get(key);
        return raw ? (JSON.parse(raw) as T) : null;
      }
    } catch {
      this.isRedisConnected = false;
    }

    const memRaw = this.getFromMemory(key);
    return memRaw ? (JSON.parse(memRaw) as T) : null;
  }

  async set(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    if (value === undefined) return;
    const ttl = this.clampTtl(ttlSeconds);
    const serialized = JSON.stringify(value);

    this.setInMemory(key, serialized, ttl);

    if (this.client && this.isRedisConnected) {
      try {
        await this.client.set(key, serialized, 'EX', ttl);
      } catch {
        this.isRedisConnected = false;
      }
    }
  }

  async getOrSet<T>(
    key: string,
    fetcher: () => Promise<T>,
    ttlSeconds: number = CACHE_TTL.LIST_SECONDS,
  ): Promise<T> {
    const cached = await this.get<T>(key);
    if (cached !== null) {
      return cached;
    }

    const fresh = await fetcher();
    await this.set(key, fresh, ttlSeconds);
    return fresh;
  }

  async del(...keys: string[]): Promise<void> {
    const validKeys = keys.filter(Boolean);
    if (validKeys.length === 0) return;

    for (const k of validKeys) {
      this.memoryFallback.delete(k);
    }

    if (this.client && this.isRedisConnected) {
      try {
        await this.client.del(...validKeys);
      } catch {
        this.isRedisConnected = false;
      }
    }
  }

  async delByPrefix(prefix: string): Promise<void> {
    for (const k of Array.from(this.memoryFallback.keys())) {
      if (k.startsWith(prefix)) {
        this.memoryFallback.delete(k);
      }
    }

    if (this.client && this.isRedisConnected) {
      try {
        let cursor = '0';
        do {
          const [nextCursor, keys] = await this.client.scan(
            cursor,
            'MATCH',
            `${prefix}*`,
            'COUNT',
            100,
          );
          cursor = nextCursor;
          if (keys.length > 0) {
            await this.client.del(...keys);
          }
        } while (cursor !== '0');
      } catch {
        this.isRedisConnected = false;
      }
    }
  }

  async flushAll(): Promise<{ backend: 'redis' | 'memory'; clearedKeys: number }> {
    const memCount = this.memoryFallback.size;
    this.memoryFallback.clear();
    this.rateLimitMemory.clear();

    if (this.client && this.isRedisConnected) {
      try {
        const dbSize = await this.client.dbsize();
        await this.client.flushdb();
        return { backend: 'redis', clearedKeys: dbSize };
      } catch {
        this.isRedisConnected = false;
      }
    }

    return { backend: 'memory', clearedKeys: memCount };
  }

  /**
   * Fixed-window atomic rate-limit counter backed by Redis (when connected)
   * with in-memory fallback. Does not clamp short windows to 60s cache floor.
   */
  async consumeRateLimit(
    key: string,
    windowMs: number,
  ): Promise<{ count: number; resetInSeconds: number }> {
    const safeWindowMs = Math.max(windowMs, 1000);
    const resetInSecondsFallback = Math.ceil(safeWindowMs / 1000);

    if (this.client && this.isRedisConnected) {
      try {
        const txResult = await this.client
          .multi()
          .incr(key)
          .pttl(key)
          .exec();

        const count = Number(txResult?.[0]?.[1] ?? 1);
        let pttl = Number(txResult?.[1]?.[1] ?? -1);
        if (count === 1 || pttl < 0) {
          await this.client.pexpire(key, safeWindowMs);
          pttl = safeWindowMs;
        }
        return {
          count,
          resetInSeconds: Math.max(1, Math.ceil(pttl / 1000)),
        };
      } catch {
        this.isRedisConnected = false;
      }
    }

    const now = Date.now();
    const existing = this.rateLimitMemory.get(key);
    if (!existing || now >= existing.expiresAt) {
      this.rateLimitMemory.set(key, {
        count: 1,
        expiresAt: now + safeWindowMs,
      });
      return { count: 1, resetInSeconds: resetInSecondsFallback };
    }

    existing.count += 1;
    const remainingMs = Math.max(1000, existing.expiresAt - now);
    return {
      count: existing.count,
      resetInSeconds: Math.ceil(remainingMs / 1000),
    };
  }

  getConnectionStatus(): { connected: boolean; backend: 'redis' | 'memory' } {
    return {
      connected: this.isRedisConnected,
      backend: this.isRedisConnected ? 'redis' : 'memory',
    };
  }
}
