import { LoggerService } from '@nestjs/common';
import * as winston from 'winston';
import * as fs from 'fs';
import * as path from 'path';

const isVercel =
  process.env.VERCEL === '1' || process.env.VERCEL_ENV !== undefined;

const SENSITIVE_LOG_KEYS = new Set([
  'password',
  'newPassword',
  'oldPassword',
  'currentPassword',
  'aadharNumber',
  'bankAccountNumber',
  'token',
  'refreshToken',
  'refresh_token',
  'access_token',
  'authorization',
]);

export function redactSensitiveMetadata(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveMetadata(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_LOG_KEYS.has(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSensitiveMetadata(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function resolveConfiguredLogLevel(
  nodeEnv = process.env.NODE_ENV,
  explicitLevel = process.env.LOG_LEVEL,
): string {
  if (explicitLevel) return explicitLevel.toLowerCase();
  return nodeEnv === 'production' ? 'info' : 'debug';
}

export class AppLogger implements LoggerService {
  private readonly logger: winston.Logger;
  private isLogging = false;

  constructor(private readonly context = 'App') {
    const configuredLevel = resolveConfiguredLogLevel();
    const isProd = process.env.NODE_ENV === 'production';

    const structuredFormat = isProd
      ? winston.format.combine(
          winston.format.timestamp(),
          winston.format.errors({ stack: true }),
          winston.format.json(),
        )
      : winston.format.combine(
          winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
          winston.format.errors({ stack: true }),
          winston.format.printf(({ timestamp, level, message, stack, ...meta }) => {
            const cleanedMeta = { ...meta };
            delete cleanedMeta.context;
            const metaSuffix =
              Object.keys(cleanedMeta).length > 0
                ? ` ${JSON.stringify(cleanedMeta)}`
                : '';
            return `${timestamp} [${level.toUpperCase()}] [${meta.context || this.context}] ${message}${metaSuffix}${
              stack ? '\n' + stack : ''
            }`;
          }),
        );

    if (isVercel || process.env.NODE_ENV === 'test') {
      this.logger = winston.createLogger({
        level: configuredLevel,
        defaultMeta: { context: this.context },
        format: structuredFormat,
        transports: [new winston.transports.Console()],
      });
      return;
    }

    const logDir = path.join(process.cwd(), 'logs');
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }

    this.logger = winston.createLogger({
      level: configuredLevel,
      defaultMeta: { context: this.context },
      format: structuredFormat,
      transports: [
        new winston.transports.Console(),
        new winston.transports.File({
          filename: path.join(logDir, 'error.log'),
          level: 'error',
        }),
        new winston.transports.File({
          filename: path.join(logDir, 'combined.log'),
        }),
      ],
      exceptionHandlers: [
        new winston.transports.File({
          filename: path.join(logDir, 'exceptions.log'),
        }),
      ],
      rejectionHandlers: [
        new winston.transports.File({
          filename: path.join(logDir, 'rejections.log'),
        }),
      ],
    });
  }

  getConfiguredLevel(): string {
    return this.logger.level;
  }

  info(message: any, meta?: Record<string, unknown> | string) {
    this.log(message, ...(meta !== undefined ? [meta] : []));
  }

  log(message: any, ...optionalParams: any[]) {
    this.safe(() => {
      const { msg, meta } = this.parseLogArgs(message, optionalParams);
      this.logger.info(msg, meta);
    });
  }

  error(message: any, ...optionalParams: any[]) {
    if (this.isLogging) {
      console.error(`[${this.context}]`, message);
      return;
    }

    this.isLogging = true;
    try {
      const { msg, meta } = this.parseLogArgs(message, optionalParams);
      const stack =
        meta.stack ||
        optionalParams.find(
          (p) =>
            typeof p === 'string' && (p.includes('at ') || p.includes('Error')),
        );

      this.logger.error(msg, stack ? { ...meta, stack } : meta);
    } finally {
      this.isLogging = false;
    }
  }

  warn(message: any, ...optionalParams: any[]) {
    this.safe(() => {
      const { msg, meta } = this.parseLogArgs(message, optionalParams);
      this.logger.warn(msg, meta);
    });
  }

  debug(message: any, ...optionalParams: any[]) {
    this.safe(() => {
      const { msg, meta } = this.parseLogArgs(message, optionalParams);
      this.logger.debug(msg, meta);
    });
  }

  verbose(message: any, ...optionalParams: any[]) {
    this.safe(() => {
      const { msg, meta } = this.parseLogArgs(message, optionalParams);
      this.logger.verbose(msg, meta);
    });
  }

  private safe(fn: () => void) {
    try {
      fn();
    } catch {
      console.log(`[${this.context}]`, 'Logger fallback');
    }
  }

  private parseLogArgs(
    message: any,
    optionalParams: any[],
  ): { msg: string; meta: Record<string, any> } {
    const meta: Record<string, any> = {};
    const extraStrings: string[] = [];

    for (const param of optionalParams) {
      if (param === undefined || param === null) continue;
      if (typeof param === 'object' && !Array.isArray(param)) {
        Object.assign(meta, redactSensitiveMetadata(param) as Record<string, any>);
      } else if (typeof param === 'string') {
        extraStrings.push(param);
      } else {
        extraStrings.push(String(param));
      }
    }

    let msg: string;
    if (typeof message === 'string') {
      msg = extraStrings.length === 1 && Object.keys(meta).length === 0
        ? (meta.context = extraStrings[0], message)
        : extraStrings.length > 0
          ? `${message} ${extraStrings.join(' ')}`
          : message;
    } else if (message instanceof Error) {
      msg = message.message;
      meta.stack = meta.stack || message.stack;
    } else {
      msg = JSON.stringify(redactSensitiveMetadata(message));
    }

    return { msg, meta };
  }
}

export const appLogger = new AppLogger();
