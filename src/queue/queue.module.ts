import { Global, Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bull';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { resolveRedisOptions } from '../common/cache/redis-config';
import {
  DEFAULT_JOB_OPTIONS,
  QUEUE_NAMES,
  isBullRedisEnabled,
} from './queue.constants';
import { QueueService } from './queue.service';
import { QueueController } from './queue.controller';

const bullRootImports = isBullRedisEnabled()
  ? [
      BullModule.forRootAsync({
        imports: [ConfigModule],
        useFactory: (configService: ConfigService) => {
          const redisOpts = resolveRedisOptions(configService);
          return {
            redis: {
              ...redisOpts,
              connectTimeout: 5000,
              enableReadyCheck: false,
              retryStrategy: (times: number) =>
                times <= 4 ? Math.min(times * 500, 2000) : null,
            },
            // Reduce idle Lua polling frequency on managed Redis (Upstash)
            settings: {
              stalledInterval: 60000,
              guardInterval: 30000,
              drainDelay: 30,
            },
            defaultJobOptions: DEFAULT_JOB_OPTIONS,
          };
        },
        inject: [ConfigService],
      }),
      BullModule.registerQueue(
        { name: QUEUE_NAMES.BULK_IMPORT },
        { name: QUEUE_NAMES.PDF_GENERATION },
        { name: QUEUE_NAMES.EMAIL_DISPATCH },
        { name: QUEUE_NAMES.CRON_TASKS },
        { name: QUEUE_NAMES.EXPORT_GENERATION },
      ),
    ]
  : [];

@Global()
@Module({
  imports: [...bullRootImports],
  controllers: [QueueController],
  providers: [QueueService],
  exports: [QueueService, ...bullRootImports],
})
export class QueueModule {}
