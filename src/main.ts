import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe, INestApplication } from '@nestjs/common';
import { AppModule } from './app.module';
import { join } from 'path';
import * as express from 'express';
import {
  generateThumbnailBufferFromBuffer,
  getOrCreateUploadThumbnail,
} from './common/utils/image-processor';
import { R2StorageService } from './common/storage/r2-storage.service';
import { createCompressionMiddleware } from './common/middleware/compression.middleware';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { AppLogger } from './common/logger';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const cookieParser = require('cookie-parser');

let cachedApp: INestApplication;

async function bootstrap(): Promise<INestApplication> {
  if (!cachedApp) {
    const app = await NestFactory.create(AppModule, {
      bufferLogs: true,
    });
    app.useLogger(new AppLogger('NestApplication'));
    app.useGlobalFilters(new AllExceptionsFilter());

    // Trust reverse proxy headers (ALB / Nginx / Vercel / Cloudflare) for HTTPS detection
    const expressApp = app.getHttpAdapter().getInstance();
    if (typeof expressApp?.set === 'function') {
      expressApp.set('trust proxy', 1);
      expressApp.disable('x-powered-by');
    }

    // Security headers & Production HTTP -> HTTPS redirect
    app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (
        process.env.NODE_ENV === 'production' &&
        process.env.ENFORCE_HTTPS !== 'false'
      ) {
        const proto = req.headers['x-forwarded-proto'];
        const isHttps =
          req.secure ||
          (typeof proto === 'string' && proto.split(',')[0].trim() === 'https');
        if (!isHttps && req.headers.host) {
          return res.redirect(301, `https://${req.headers.host}${req.originalUrl}`);
        }
      }

      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('X-XSS-Protection', '1; mode=block');
      res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
      res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
      if (process.env.NODE_ENV === 'production') {
        res.setHeader(
          'Strict-Transport-Security',
          'max-age=31536000; includeSubDomains',
        );
      }
      next();
    });

    // Enable cookie-parser for HTTP-Only cookie authentication
    app.use(cookieParser());

    // Enable Brotli & Gzip response compression
    app.use(createCompressionMiddleware({ threshold: 1024 }));

    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );

    const allowedOrigins = process.env.ALLOWED_ORIGINS
      ? process.env.ALLOWED_ORIGINS.split(',')
      : [
          'http://localhost:3001',
          'http://localhost:3000',
          'https://school-erp-frontend-eta.vercel.app',
        ];

    app.enableCors({
      origin: allowedOrigins,
      methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
      allowedHeaders: 'Content-Type, Authorization',
      credentials: true, // Required for cross-domain cookie transmission
    });

    // On-demand cached WebP thumbnail endpoint for local or R2-backed uploaded images
    app.use('/uploads/thumbnail', async (req: express.Request, res: express.Response) => {
      const src = typeof req.query.src === 'string' ? req.query.src : '';
      const width = Number(req.query.w) || 120;
      const height = Number(req.query.h) || 120;

      if (!src) {
        return res.status(400).json({ message: 'Missing src query parameter' });
      }

      try {
        const thumbPath = await getOrCreateUploadThumbnail(src, width, height);
        if (thumbPath) {
          res.setHeader('Content-Type', 'image/webp');
          res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
          return res.sendFile(thumbPath);
        }

        const r2Storage = app.get(R2StorageService, { strict: false });
        if (r2Storage?.isEnabled()) {
          let r2Key: string | null = null;
          const cleanSrc = src.split('?')[0];
          const photoMatch = cleanSrc.match(/^\/?uploads\/photos\/([^/]+)\/([^/]+)$/);
          if (photoMatch) {
            r2Key = `schools/${photoMatch[1]}/photos/${photoMatch[2]}`;
          } else if (cleanSrc.startsWith('schools/')) {
            r2Key = cleanSrc;
          } else if (cleanSrc.startsWith('http')) {
            try {
              const parsed = new URL(cleanSrc);
              const idx = parsed.pathname.indexOf('/schools/');
              if (idx >= 0) {
                r2Key = parsed.pathname.slice(idx + 1);
              }
            } catch {
              r2Key = null;
            }
          }

          if (r2Key) {
            const imgBuf = await r2Storage.getObjectBuffer(r2Key);
            if (imgBuf) {
              const thumbBuf = await generateThumbnailBufferFromBuffer(
                imgBuf,
                width,
                height,
              );
              res.setHeader('Content-Type', 'image/webp');
              res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
              return res.send(thumbBuf);
            }
          }
        }

        return res.status(404).json({ message: 'Thumbnail source not found' });
      } catch {
        return res.status(500).json({ message: 'Failed to generate thumbnail' });
      }
    });

    // Serve static files from the 'uploads' directory with long-lived browser caching
    app.use(
      '/uploads',
      express.static(join(process.cwd(), 'uploads'), {
        maxAge: '7d',
      }),
    );

    // R2 fallback for legacy /uploads/photos/<schoolId>/<file> paths when disk is stateless
    app.use('/uploads/photos', async (req: express.Request, res: express.Response, next: express.NextFunction) => {
      const r2Storage = app.get(R2StorageService, { strict: false });
      if (!r2Storage?.isEnabled()) return next();
      const rel = req.path.replace(/^\/+/, '');
      const parts = rel.split('/').filter(Boolean);
      if (parts.length !== 2) return next();
      const [schoolSeg, fileSeg] = parts;
      try {
        const buf = await r2Storage.getObjectBuffer(`schools/${schoolSeg}/photos/${fileSeg}`);
        if (!buf) return next();
        res.setHeader(
          'Content-Type',
          fileSeg.endsWith('.webp') ? 'image/webp' : 'image/png',
        );
        res.setHeader('Cache-Control', 'public, max-age=604800');
        return res.send(buf);
      } catch {
        return next();
      }
    });

    await app.init();
    cachedApp = app;
  }
  return cachedApp;
}

// Local development
if (process.env.NODE_ENV !== 'production' && !process.env.VERCEL) {
  bootstrap().then(async (app) => {
    const port = process.env.PORT || 3000;
    await app.listen(port, '0.0.0.0');
    console.log(`Application is running on: ${await app.getUrl()}`);
  });
}

// Export for Vercel
export default async (req: any, res: any) => {
  const app = await bootstrap();
  const instance = app.getHttpAdapter().getInstance();
  instance(req, res);
};
