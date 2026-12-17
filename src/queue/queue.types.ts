import { Role } from '@prisma/client';
import { QueueName } from './queue.constants';

export type QueueJobState =
  | 'waiting'
  | 'active'
  | 'completed'
  | 'failed'
  | 'delayed'
  | 'paused'
  | 'stuck';

export interface JobProgressSnapshot {
  percentage: number;
  processedRows?: number;
  totalRows?: number;
  importedCount?: number;
  skippedCount?: number;
  stage?: string;
}

export interface QueuedJobContext {
  id: string;
  queue: QueueName;
  name: string;
  data: any;
  updateProgress: (progress: number | JobProgressSnapshot) => Promise<void>;
}

export type QueueTaskHandler<T = any, R = any> = (
  ctx: QueuedJobContext,
) => Promise<R>;

export interface NormalizedJobStatus<R = any> {
  jobId: string;
  queue: string;
  name: string;
  status: QueueJobState;
  progress: number;
  processedRows?: number;
  totalRows?: number;
  importedCount?: number;
  skippedCount?: number;
  stage?: string;
  result?: R;
  error?: string;
  mode: 'redis-bull' | 'in-process';
  createdAt: string;
  finishedAt?: string;
}

export interface QueueRequester {
  userId?: string;
  role: Role;
  schoolId?: string;
}
