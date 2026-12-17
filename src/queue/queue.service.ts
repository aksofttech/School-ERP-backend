import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import { Role } from '@prisma/client';
import type { CronRepeatOptions, Job, JobOptions, Queue } from 'bull';
import * as crypto from 'crypto';
import {
  DEFAULT_JOB_OPTIONS,
  QUEUE_NAMES,
  QueueName,
} from './queue.constants';
import {
  JobProgressSnapshot,
  NormalizedJobStatus,
  QueueRequester,
  QueueTaskHandler,
} from './queue.types';

interface LocalJobRecord {
  id: string;
  queue: QueueName;
  name: string;
  data: any;
  status: 'waiting' | 'active' | 'completed' | 'failed';
  progress: number | JobProgressSnapshot;
  result?: any;
  error?: string;
  createdAt: Date;
  finishedAt?: Date;
}

const MAX_LOCAL_JOBS = 200;

@Injectable()
export class QueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(QueueService.name);
  private readonly queues = new Map<QueueName, Queue>();
  private readonly handlers = new Map<string, QueueTaskHandler>();
  private readonly localJobs = new Map<string, LocalJobRecord>();
  private readonly localQueueTimers = new Set<NodeJS.Timeout>();
  private readonly redisWarningLogged = new Set<string>();

  constructor(
    @Optional()
    @InjectQueue(QUEUE_NAMES.BULK_IMPORT)
    private readonly bulkImportQueue?: Queue,
    @Optional()
    @InjectQueue(QUEUE_NAMES.PDF_GENERATION)
    private readonly pdfGenerationQueue?: Queue,
    @Optional()
    @InjectQueue(QUEUE_NAMES.EMAIL_DISPATCH)
    private readonly emailDispatchQueue?: Queue,
    @Optional()
    @InjectQueue(QUEUE_NAMES.CRON_TASKS)
    private readonly cronTasksQueue?: Queue,
    @Optional()
    @InjectQueue(QUEUE_NAMES.EXPORT_GENERATION)
    private readonly exportGenerationQueue?: Queue,
  ) {
    if (bulkImportQueue) {
      this.queues.set(QUEUE_NAMES.BULK_IMPORT, bulkImportQueue);
    }
    if (pdfGenerationQueue) {
      this.queues.set(QUEUE_NAMES.PDF_GENERATION, pdfGenerationQueue);
    }
    if (emailDispatchQueue) {
      this.queues.set(QUEUE_NAMES.EMAIL_DISPATCH, emailDispatchQueue);
    }
    if (cronTasksQueue) {
      this.queues.set(QUEUE_NAMES.CRON_TASKS, cronTasksQueue);
    }
    if (exportGenerationQueue) {
      this.queues.set(QUEUE_NAMES.EXPORT_GENERATION, exportGenerationQueue);
    }
  }

  onModuleInit(): void {
    for (const [name, queue] of this.queues.entries()) {
      queue.on('error', (err: Error) => {
        if (!this.redisWarningLogged.has(name)) {
          this.redisWarningLogged.add(name);
          this.logger.warn(
            `Bull queue "${name}" Redis unavailable (${err?.message || 'connection error'}). Falling back to in-process async worker until Redis connects.`,
          );
        }
      });
      queue.on('ready', () => {
        this.redisWarningLogged.delete(name);
        this.logger.log(`Bull queue "${name}" connected to Redis.`);
      });
    }
  }

  async onModuleDestroy(): Promise<void> {
    for (const timer of this.localQueueTimers) {
      clearTimeout(timer);
    }
    this.localQueueTimers.clear();
    this.localJobs.clear();

    await Promise.all(
      Array.from(this.queues.values()).map((q) =>
        q.close(true).catch(() => undefined),
      ),
    );
  }

  private handlerKey(queue: QueueName, jobName: string): string {
    return `${queue}:${jobName}`;
  }

  registerHandler<T = any, R = any>(
    queue: QueueName,
    jobName: string,
    handler: QueueTaskHandler<T, R>,
  ): void {
    this.handlers.set(this.handlerKey(queue, jobName), handler);
  }

  isRedisQueueReady(queueName: QueueName): boolean {
    const queue = this.queues.get(queueName);
    return Boolean(queue && (queue as any).client?.status === 'ready');
  }

  async enqueue<T = any>(
    queueName: QueueName,
    jobName: string,
    data: T,
    options?: JobOptions,
  ): Promise<{
    jobId: string;
    queue: QueueName;
    name: string;
    status: 'waiting';
    mode: 'redis-bull' | 'in-process';
  }> {
    const mergedOptions: JobOptions = {
      ...DEFAULT_JOB_OPTIONS,
      ...options,
    };

    const bullQueue = this.queues.get(queueName);
    if (bullQueue && this.isRedisQueueReady(queueName)) {
      try {
        const job = await bullQueue.add(jobName, data, mergedOptions);
        return {
          jobId: String(job.id),
          queue: queueName,
          name: jobName,
          status: 'waiting',
          mode: 'redis-bull',
        };
      } catch (err: any) {
        this.logger.warn(
          `Bull enqueue failed on "${queueName}/${jobName}" (${err?.message}). Running via in-process background worker.`,
        );
      }
    }

    return this.enqueueLocally(queueName, jobName, data);
  }

  private enqueueLocally<T = any>(
    queueName: QueueName,
    jobName: string,
    data: T,
  ): {
    jobId: string;
    queue: QueueName;
    name: string;
    status: 'waiting';
    mode: 'in-process';
  } {
    if (this.localJobs.size >= MAX_LOCAL_JOBS) {
      const oldestKey = this.localJobs.keys().next().value;
      if (oldestKey) {
        this.localJobs.delete(oldestKey);
      }
    }

    const jobId = `local-${crypto.randomUUID()}`;
    const record: LocalJobRecord = {
      id: jobId,
      queue: queueName,
      name: jobName,
      data,
      status: 'waiting',
      progress: { percentage: 0, stage: 'Queued in background' },
      createdAt: new Date(),
    };
    this.localJobs.set(jobId, record);

    const handler = this.handlers.get(this.handlerKey(queueName, jobName));
    if (!handler) {
      record.status = 'failed';
      record.error = `No handler registered for ${queueName}:${jobName}`;
      record.finishedAt = new Date();
      return {
        jobId,
        queue: queueName,
        name: jobName,
        status: 'waiting',
        mode: 'in-process',
      };
    }

    const timer = setTimeout(async () => {
      this.localQueueTimers.delete(timer);
      record.status = 'active';
      try {
        const result = await handler({
          id: jobId,
          queue: queueName,
          name: jobName,
          data,
          updateProgress: async (progress) => {
            record.progress = progress;
          },
        });
        record.status = 'completed';
        record.progress = {
          ...(typeof record.progress === 'object' ? record.progress : {}),
          percentage: 100,
          ...(result && typeof result === 'object'
            ? {
                importedCount: result.importedCount,
                skippedCount: result.skippedCount,
                processedRows: result.processedRows ?? result.importedCount,
                totalRows: result.totalRows ?? result.importedCount,
              }
            : {}),
          stage: 'Completed',
        };
        record.result = result;
        record.finishedAt = new Date();
      } catch (err: any) {
        record.status = 'failed';
        record.error = err?.message || 'Background job failed';
        record.finishedAt = new Date();
        this.logger.error(
          `In-process job ${jobId} (${queueName}/${jobName}) failed: ${record.error}`,
        );
      }
    }, 10);

    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.localQueueTimers.add(timer);

    return {
      jobId,
      queue: queueName,
      name: jobName,
      status: 'waiting',
      mode: 'in-process',
    };
  }

  async scheduleRepeatable(
    queueName: QueueName,
    jobName: string,
    data: any,
    repeat: CronRepeatOptions,
  ): Promise<boolean> {
    const bullQueue = this.queues.get(queueName);
    if (!bullQueue || !this.isRedisQueueReady(queueName)) {
      return false;
    }

    try {
      const existing = await bullQueue.getRepeatableJobs();
      for (const item of existing) {
        if (item.name === jobName && item.cron !== repeat.cron) {
          await bullQueue.removeRepeatableByKey(item.key);
        }
      }

      await bullQueue.add(jobName, data, {
        ...DEFAULT_JOB_OPTIONS,
        repeat,
        jobId: `cron-${jobName}`,
      });
      return true;
    } catch (err: any) {
      this.logger.warn(
        `Could not schedule Bull repeatable job "${jobName}": ${err?.message}`,
      );
      return false;
    }
  }

  private assertJobTenantAccess(
    jobData: any,
    requester?: QueueRequester,
  ): void {
    if (!requester) return;
    if (requester.role === Role.SUPER_ADMIN) return;

    const jobSchoolId = jobData?.schoolId;
    if (
      jobSchoolId &&
      requester.schoolId &&
      jobSchoolId !== requester.schoolId
    ) {
      throw new ForbiddenException(
        'Access denied to background job outside your school',
      );
    }

    if (
      requester.role !== Role.SCHOOL_ADMIN &&
      jobData?.requestedByUserId &&
      requester.userId &&
      jobData.requestedByUserId !== requester.userId
    ) {
      throw new ForbiddenException('Access denied to this background job');
    }
  }

  private extractProgressFields(rawProgress: any): {
    progress: number;
    processedRows?: number;
    totalRows?: number;
    importedCount?: number;
    skippedCount?: number;
    stage?: string;
  } {
    if (typeof rawProgress === 'number') {
      return { progress: rawProgress };
    }
    if (rawProgress && typeof rawProgress === 'object') {
      return {
        progress: Number(rawProgress.percentage ?? 0),
        processedRows: rawProgress.processedRows,
        totalRows: rawProgress.totalRows,
        importedCount: rawProgress.importedCount,
        skippedCount: rawProgress.skippedCount,
        stage: rawProgress.stage,
      };
    }
    return { progress: 0 };
  }

  async getJobStatus<R = any>(
    queueName: QueueName,
    jobId: string,
    requester?: QueueRequester,
  ): Promise<NormalizedJobStatus<R>> {
    const localRecord = this.localJobs.get(jobId);
    if (localRecord && localRecord.queue === queueName) {
      this.assertJobTenantAccess(localRecord.data, requester);
      const progressFields = this.extractProgressFields(localRecord.progress);
      return {
        jobId: localRecord.id,
        queue: localRecord.queue,
        name: localRecord.name,
        status: localRecord.status,
        ...progressFields,
        ...(localRecord.result !== undefined
          ? { result: localRecord.result }
          : {}),
        ...(localRecord.error ? { error: localRecord.error } : {}),
        mode: 'in-process',
        createdAt: localRecord.createdAt.toISOString(),
        ...(localRecord.finishedAt
          ? { finishedAt: localRecord.finishedAt.toISOString() }
          : {}),
      };
    }

    const bullQueue = this.queues.get(queueName);
    if (bullQueue && this.isRedisQueueReady(queueName)) {
      const job: Job | null = await bullQueue.getJob(jobId);
      if (job) {
        this.assertJobTenantAccess(job.data, requester);
        const state = await job.getState();
        const rawProgress = job.progress();
        const progressFields = this.extractProgressFields(rawProgress);
        return {
          jobId: String(job.id),
          queue: queueName,
          name: job.name,
          status: state,
          ...progressFields,
          ...(state === 'completed' ? { result: job.returnvalue } : {}),
          ...(state === 'failed' && job.failedReason
            ? { error: job.failedReason }
            : {}),
          mode: 'redis-bull',
          createdAt: new Date(job.timestamp).toISOString(),
          ...(job.finishedOn
            ? { finishedAt: new Date(job.finishedOn).toISOString() }
            : {}),
        };
      }
    }

    throw new NotFoundException(
      `Background job ${jobId} not found in queue ${queueName}`,
    );
  }

  async getQueueStats(): Promise<
    Record<
      string,
      {
        mode: 'redis-bull' | 'in-process';
        counts: Record<string, number>;
      }
    >
  > {
    const summary: Record<
      string,
      { mode: 'redis-bull' | 'in-process'; counts: Record<string, number> }
    > = {};

    for (const queueName of Object.values(QUEUE_NAMES)) {
      const bullQueue = this.queues.get(queueName);
      if (bullQueue && this.isRedisQueueReady(queueName)) {
        const counts = await bullQueue.getJobCounts();
        summary[queueName] = {
          mode: 'redis-bull',
          counts: counts as unknown as Record<string, number>,
        };
        continue;
      }

      const localForQueue = Array.from(this.localJobs.values()).filter(
        (j) => j.queue === queueName,
      );
      summary[queueName] = {
        mode: 'in-process',
        counts: {
          waiting: localForQueue.filter((j) => j.status === 'waiting').length,
          active: localForQueue.filter((j) => j.status === 'active').length,
          completed: localForQueue.filter((j) => j.status === 'completed')
            .length,
          failed: localForQueue.filter((j) => j.status === 'failed').length,
        },
      };
    }

    return summary;
  }
}
