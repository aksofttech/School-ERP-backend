import { Controller, Get, HttpCode, HttpStatus, Optional, Res } from '@nestjs/common';
import { Response } from 'express';
import { PrismaService } from './prisma/prisma.service';
import { RedisCacheService } from './common/cache/redis-cache.service';
import { R2StorageService } from './common/storage/r2-storage.service';

@Controller()
export class AppController {
  constructor(
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly cache?: RedisCacheService,
    @Optional() private readonly r2Storage?: R2StorageService,
  ) {}

  @Get()
  getHello(): any {
    return {
      status: 'success',
      message: 'School ERP API is running',
      timestamp: new Date().toISOString(),
      version: '1.0.0',
    };
  }

  /**
   * Public uptime & readiness probe for UptimeRobot / Load Balancers (1-min check).
   */
  @Get('health')
  @HttpCode(HttpStatus.OK)
  async getHealth(@Res({ passthrough: true }) res?: Response) {
    const dbStatus = this.prisma
      ? await this.prisma.ping()
      : { connected: true, latencyMs: 0, readReplicaConfigured: false };
    const cacheStatus = this.cache
      ? this.cache.getConnectionStatus()
      : { connected: false, backend: 'memory' as const };
    const storageStatus = this.r2Storage
      ? this.r2Storage.getStatus()
      : {
          enabled: false,
          provider: 'local-disk' as const,
          bucket: null,
          endpoint: null,
          region: 'auto',
          publicUrlConfigured: false,
        };
    const mem = process.memoryUsage();
    const healthy = dbStatus.connected;

    if (res && !healthy) {
      res.status(HttpStatus.SERVICE_UNAVAILABLE);
    }

    return {
      status: healthy ? 'ok' : 'degraded',
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      environment: process.env.NODE_ENV || 'development',
      database: dbStatus,
      cache: cacheStatus,
      storage: storageStatus,
      memory: {
        heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
        heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024),
        rssMB: Math.round(mem.rss / 1024 / 1024),
      },
    };
  }
}
