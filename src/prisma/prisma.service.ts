import {
  Injectable,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import { AppLogger } from '../common/logger';

export const DEFAULT_SLOW_QUERY_THRESHOLD_MS = 1000;

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new AppLogger(PrismaService.name);
  private readonly slowQueryThresholdMs: number;
  private readonly hasReadReplicaUrl: boolean;

  constructor(private configService: ConfigService) {
    const isLoggingEnabled =
      configService.get<string>('PRISMA_LOGGING') === 'true';
    const slowThreshold =
      Number(configService.get('SLOW_QUERY_THRESHOLD_MS')) ||
      DEFAULT_SLOW_QUERY_THRESHOLD_MS;

    super({
      log: [
        { emit: 'event', level: 'query' },
        { emit: 'stdout', level: 'warn' },
        { emit: 'stdout', level: 'error' },
        ...(isLoggingEnabled ? [{ emit: 'stdout' as const, level: 'info' as const }] : []),
      ],
    });

    this.slowQueryThresholdMs = slowThreshold;
    this.hasReadReplicaUrl = Boolean(configService.get<string>('DATABASE_READ_URL'));

    (this as any).$on('query', (e: any) => {
      this.handleQueryEvent(e, isLoggingEnabled);
    });
  }

  /**
   * Tracks slow database queries (> 1000ms by default) and optional verbose debug query logs.
   */
  handleQueryEvent(
    e: { query?: string; duration?: number; target?: string },
    verboseLogging = false,
  ): boolean {
    const durationMs = Number(e?.duration ?? 0);
    if (durationMs >= this.slowQueryThresholdMs) {
      this.logger.warn('Slow database query detected', {
        slowQuery: true,
        durationMs,
        thresholdMs: this.slowQueryThresholdMs,
        query: String(e?.query || '').slice(0, 400),
      });
      return true;
    }

    if (verboseLogging) {
      this.logger.debug('Database query executed', {
        durationMs,
        query: String(e?.query || '').slice(0, 200),
      });
    }
    return false;
  }

  async ping(): Promise<{ connected: boolean; latencyMs: number; readReplicaConfigured: boolean }> {
    const start = Date.now();
    try {
      await this.$queryRaw`SELECT 1`;
      return {
        connected: true,
        latencyMs: Date.now() - start,
        readReplicaConfigured: this.hasReadReplicaUrl,
      };
    } catch {
      return {
        connected: false,
        latencyMs: Date.now() - start,
        readReplicaConfigured: this.hasReadReplicaUrl,
      };
    }
  }

  async onModuleInit() {
    const maxRetries = this.configService.get<number>('DB_RETRY_ATTEMPTS') || 5;
    const retryDelay = this.configService.get<number>('DB_RETRY_DELAY') || 2000;

    let currentAttempt = 0;
    let connected = false;

    while (currentAttempt < maxRetries && !connected) {
      try {
        currentAttempt++;
        await this.$connect();
        this.logger.log('Successfully connected to the database');
        connected = true;
      } catch (error) {
        this.logger.error(
          `Failed to connect to the database (Attempt ${currentAttempt}/${maxRetries}). Error: ${error.message}`,
        );

        if (currentAttempt < maxRetries) {
          this.logger.log(`Retrying in ${retryDelay}ms...`);
          await new Promise((resolve) => setTimeout(resolve, retryDelay));
        } else {
          this.logger.error(
            'Max database connection retries reached. Exiting...',
          );
          throw error;
        }
      }
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
