import express = require('express');
import * as zlib from 'zlib';
import request = require('supertest');
import { createCompressionMiddleware } from './compression.middleware';

describe('createCompressionMiddleware', () => {
  const largePayload = {
    data: Array.from({ length: 40 }, (_, i) => ({
      id: `item-${i}`,
      name: `Sample School Record Number ${i}`,
      description: 'Reusable compressible JSON payload for response compression testing',
    })),
  };

  function createTestApp() {
    const app = express();
    app.use(createCompressionMiddleware({ threshold: 512 }));

    app.get('/large-json', (_req, res) => {
      res.json(largePayload);
    });

    app.get('/tiny-json', (_req, res) => {
      res.json({ ok: true });
    });

    app.get('/image.webp', (_req, res) => {
      res.setHeader('Content-Type', 'image/webp');
      res.send(Buffer.alloc(2048, 7));
    });

    return app;
  }

  it('compresses large JSON responses with Brotli when br is accepted', async () => {
    const app = createTestApp();
    const res = await request(app)
      .get('/large-json')
      .set('Accept-Encoding', 'br, gzip')
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on('data', (c) => chunks.push(c));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('br');
    expect(res.headers['vary']).toContain('Accept-Encoding');

    const decoded = JSON.parse(zlib.brotliDecompressSync(res.body).toString('utf8'));
    expect(decoded.data).toHaveLength(40);
  });

  it('compresses large JSON responses with Gzip when only gzip is accepted', async () => {
    const app = createTestApp();
    const res = await request(app)
      .get('/large-json')
      .set('Accept-Encoding', 'gzip');

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(res.body.data).toHaveLength(40);
  });

  it('skips compression for small payloads below threshold and binary image/webp responses', async () => {
    const app = createTestApp();

    const tinyRes = await request(app)
      .get('/tiny-json')
      .set('Accept-Encoding', 'br, gzip');
    expect(tinyRes.status).toBe(200);
    expect(tinyRes.headers['content-encoding']).toBeUndefined();
    expect(tinyRes.body).toEqual({ ok: true });

    const imgRes = await request(app)
      .get('/image.webp')
      .set('Accept-Encoding', 'br, gzip');
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers['content-encoding']).toBeUndefined();
  });
});
