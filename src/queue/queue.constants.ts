import type { JobOptions } from 'bull';

export const QUEUE_NAMES = {
  BULK_IMPORT: 'bulk-import',
  PDF_GENERATION: 'pdf-generation',
  EMAIL_DISPATCH: 'email-dispatch',
  CRON_TASKS: 'cron-tasks',
  EXPORT_GENERATION: 'export-generation',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

export const JOB_NAMES = {
  IMPORT_STUDENTS: 'import-students',
  IMPORT_TEACHERS: 'import-teachers',
  GENERATE_REPORT_CARD: 'generate-report-card',
  GENERATE_CLASS_REPORT_CARDS: 'generate-class-report-cards',
  GENERATE_CLASS_ADMIT_CARDS: 'generate-class-admit-cards',
  GENERATE_CLASS_ID_CARDS: 'generate-class-id-cards',
  GENERATE_FEE_RECEIPT: 'generate-fee-receipt',
  GENERATE_ID_CARD: 'generate-id-card',
  SEND_BULK_EMAIL: 'send-bulk-email',
  SEND_FEE_REMINDERS: 'send-fee-reminders',
  MIDNIGHT_ATTENDANCE_REPORT: 'midnight-attendance-report',
  MONTHLY_FEE_INVOICES: 'monthly-fee-invoices',
  RUN_EXPORT: 'run-export',
} as const;

/**
 * Automatic Redis cleanup options so completed/failed jobs never exhaust Redis RAM.
 * Keeps up to 50 completed jobs for 1 hour so frontend 2s polling can inspect results,
 * and up to 100 failed jobs for 24 hours for diagnostics.
 */
export const DEFAULT_JOB_OPTIONS: JobOptions = {
  removeOnComplete: { age: 3600, count: 50 },
  removeOnFail: { age: 86400, count: 100 },
  attempts: 3,
  backoff: {
    type: 'exponential',
    delay: 2000,
  },
};

export function isBullRedisEnabled(): boolean {
  return (
    process.env.NODE_ENV !== 'test' &&
    process.env.DISABLE_REDIS !== 'true'
  );
}
