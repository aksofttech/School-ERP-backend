import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { AppLogger } from '../logger';

/**
 * Lightweight zero-dependency Sentry Envelope reporter.
 * Only transmits server errors (>= 500) when SENTRY_DSN is set.
 */
async function reportToSentryIfConfigured(
  error: unknown,
  context: Record<string, unknown>,
): Promise<void> {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return;

  try {
    const parsed = new URL(dsn);
    const publicKey = parsed.username;
    const projectId = parsed.pathname.replace(/^\//, '');
    if (!publicKey || !projectId) return;

    const envelopeUrl = `${parsed.protocol}//${parsed.host}/api/${projectId}/envelope/`;
    const eventId = Math.random().toString(36).slice(2).padEnd(32, '0').slice(0, 32);
    const errObj = error instanceof Error ? error : new Error(String(error));

    const header = JSON.stringify({ event_id: eventId, dsn });
    const itemHeader = JSON.stringify({ type: 'event' });
    const payload = JSON.stringify({
      event_id: eventId,
      timestamp: new Date().toISOString(),
      level: 'error',
      platform: 'node',
      environment: process.env.NODE_ENV || 'development',
      message: errObj.message,
      extra: context,
    });

    await fetch(envelopeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-sentry-envelope',
        'X-Sentry-Auth': `Sentry sentry_version=7, sentry_key=${publicKey}`,
      },
      body: `${header}\n${itemHeader}\n${payload}`,
    });
  } catch {
    // Telemetry errors must never break API error responses
  }
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new AppLogger('ExceptionFilter');

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    const exceptionResponse =
      exception instanceof HttpException ? exception.getResponse() : null;

    const rawMessage =
      typeof exceptionResponse === 'object' && exceptionResponse !== null
        ? (exceptionResponse as any).message
        : exception instanceof Error
          ? exception.message
          : 'Internal server error';

    const logContext = {
      method: request?.method,
      path: request?.originalUrl || request?.url,
      statusCode: status,
      userId: (request as any)?.user?.userId || null,
      ip: request?.ip,
      stack: exception instanceof Error ? exception.stack : undefined,
    };

    if (status >= 500) {
      this.logger.error('Unhandled server exception', {
        ...logContext,
        error: Array.isArray(rawMessage) ? rawMessage.join('; ') : rawMessage,
      });
      void reportToSentryIfConfigured(exception, logContext);
    } else if (status === 429 || status === 401 || status === 403) {
      this.logger.warn('Security or access control rejection', logContext);
    }

    const clientMessage =
      status >= 500
        ? 'Kuch technical dikkat aa gayi hai. Kripya 2 minute baad try karein.'
        : rawMessage;

    response.status(status).json({
      statusCode: status,
      message: clientMessage,
      path: request?.originalUrl || request?.url,
      timestamp: new Date().toISOString(),
    });
  }
}
