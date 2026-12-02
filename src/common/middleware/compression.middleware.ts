import { NextFunction, Request, Response } from 'express';
import * as zlib from 'zlib';

export interface CompressionOptions {
  threshold?: number;
}

const COMPRESSIBLE_CONTENT_TYPE_RE =
  /^(text\/|application\/(json|javascript|xml|x-javascript|vnd\.api\+json|problem\+json)|image\/svg\+xml)/i;

const NON_COMPRESSIBLE_CONTENT_TYPE_RE =
  /^(image\/(?!svg\+xml)|video\/|audio\/|application\/(pdf|zip|gzip|x-rar-compressed|octet-stream))/i;

function selectEncoding(acceptEncodingHeader?: string | string[]): 'br' | 'gzip' | 'deflate' | null {
  if (!acceptEncodingHeader) return null;
  const header = Array.isArray(acceptEncodingHeader)
    ? acceptEncodingHeader.join(',')
    : acceptEncodingHeader;
  const lower = header.toLowerCase();

  if (/\bbr\b/.test(lower)) return 'br';
  if (/\bgzip\b/.test(lower)) return 'gzip';
  if (/\bdeflate\b/.test(lower)) return 'deflate';
  return null;
}

function isCompressible(res: Response): boolean {
  if (res.statusCode === 204 || res.statusCode === 304) {
    return false;
  }

  if (res.getHeader('Content-Encoding')) {
    return false;
  }

  const cacheControl = String(res.getHeader('Cache-Control') || '');
  if (/no-transform/i.test(cacheControl)) {
    return false;
  }

  const contentType = String(res.getHeader('Content-Type') || '');
  if (!contentType) {
    return false;
  }

  if (NON_COMPRESSIBLE_CONTENT_TYPE_RE.test(contentType)) {
    return false;
  }

  return COMPRESSIBLE_CONTENT_TYPE_RE.test(contentType);
}

function appendVaryHeader(res: Response, value: string): void {
  const existing = res.getHeader('Vary');
  if (!existing) {
    res.setHeader('Vary', value);
    return;
  }
  const existingStr = Array.isArray(existing) ? existing.join(', ') : String(existing);
  const parts = existingStr.split(',').map((s) => s.trim().toLowerCase());
  if (!parts.includes(value.toLowerCase())) {
    res.setHeader('Vary', `${existingStr}, ${value}`);
  }
}

function createCompressor(encoding: 'br' | 'gzip' | 'deflate'): zlib.BrotliCompress | zlib.Gzip | zlib.Deflate {
  if (encoding === 'br') {
    return zlib.createBrotliCompress({
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
      },
    });
  }
  if (encoding === 'gzip') {
    return zlib.createGzip({
      level: zlib.constants.Z_DEFAULT_COMPRESSION,
    });
  }
  return zlib.createDeflate();
}

/**
 * Response compression middleware supporting Brotli (`br`), Gzip (`gzip`), and Deflate.
 * Compresses JSON/text responses above the byte threshold while leaving images/binary assets untouched.
 */
export function createCompressionMiddleware(options: CompressionOptions = {}) {
  const threshold = options.threshold ?? 1024;

  return function compressionMiddleware(req: Request, res: Response, next: NextFunction): void {
    if (req.method === 'HEAD') {
      return next();
    }

    const encoding = selectEncoding(req.headers['accept-encoding']);
    if (!encoding) {
      return next();
    }

    appendVaryHeader(res, 'Accept-Encoding');

    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    const origWriteHead = res.writeHead.bind(res);

    let state: 'pending' | 'bypass' | 'compress' = 'pending';
    let bufferedChunks: Buffer[] = [];
    let bufferedLength = 0;
    let compressor: zlib.BrotliCompress | zlib.Gzip | zlib.Deflate | null = null;
    let ended = false;
    let headStatusCode: number | null = null;
    let headStatusMessage: string | undefined;

    const toBuffer = (chunk: any, chunkEncoding?: BufferEncoding): Buffer => {
      if (Buffer.isBuffer(chunk)) return chunk;
      if (typeof chunk === 'string') return Buffer.from(chunk, chunkEncoding || 'utf8');
      if (chunk instanceof Uint8Array) return Buffer.from(chunk);
      return Buffer.from(String(chunk));
    };

    const flushHeadIfExplicit = () => {
      if (headStatusCode !== null) {
        const status = headStatusCode;
        const msg = headStatusMessage;
        headStatusCode = null;
        headStatusMessage = undefined;
        if (msg !== undefined) {
          origWriteHead(status, msg);
        } else {
          origWriteHead(status);
        }
      }
    };

    const restoreUncompressed = () => {
      state = 'bypass';
      res.write = origWrite;
      res.end = origEnd;
      res.writeHead = origWriteHead;
      flushHeadIfExplicit();
      for (const buf of bufferedChunks) {
        origWrite(buf);
      }
      bufferedChunks = [];
      bufferedLength = 0;
    };

    const startCompressedStream = () => {
      state = 'compress';
      res.writeHead = origWriteHead;
      res.removeHeader('Content-Length');
      res.setHeader('Content-Encoding', encoding);
      appendVaryHeader(res, 'Accept-Encoding');
      flushHeadIfExplicit();

      compressor = createCompressor(encoding);
      compressor.on('data', (compressedChunk: Buffer) => {
        origWrite(compressedChunk);
      });
      compressor.on('end', () => {
        if (!ended) {
          ended = true;
          origEnd();
        }
      });
      compressor.on('error', () => {
        if (!ended) {
          ended = true;
          origEnd();
        }
      });

      for (const buf of bufferedChunks) {
        compressor.write(buf);
      }
      bufferedChunks = [];
      bufferedLength = 0;
    };

    res.writeHead = function patchedWriteHead(
      statusCode: number,
      reasonOrHeaders?: string | Record<string, any>,
      maybeHeaders?: Record<string, any>,
    ): any {
      res.statusCode = statusCode;
      headStatusCode = statusCode;
      let headersObj: Record<string, any> | undefined;

      if (typeof reasonOrHeaders === 'string') {
        res.statusMessage = reasonOrHeaders;
        headStatusMessage = reasonOrHeaders;
        headersObj = maybeHeaders;
      } else {
        headersObj = reasonOrHeaders;
      }

      if (headersObj && typeof headersObj === 'object') {
        for (const [k, v] of Object.entries(headersObj)) {
          if (v !== undefined) {
            res.setHeader(k, v);
          }
        }
      }

      return res;
    } as any;

    res.write = function patchedWrite(chunk: any, arg2?: any, arg3?: any): boolean {
      const chunkEncoding: BufferEncoding | undefined = typeof arg2 === 'string' ? (arg2 as BufferEncoding) : undefined;
      const cb: (() => void) | undefined = typeof arg2 === 'function' ? arg2 : typeof arg3 === 'function' ? arg3 : undefined;

      if (!chunk) {
        if (cb) cb();
        return true;
      }

      const buf = toBuffer(chunk, chunkEncoding);

      if (state === 'bypass') {
        return origWrite(buf, cb as any);
      }

      if (state === 'compress' && compressor) {
        return compressor.write(buf, cb);
      }

      bufferedChunks.push(buf);
      bufferedLength += buf.length;

      if (bufferedLength >= threshold) {
        if (isCompressible(res)) {
          startCompressedStream();
        } else {
          restoreUncompressed();
        }
      }

      if (cb && state === 'pending') {
        cb();
      }
      return true;
    } as any;

    res.end = function patchedEnd(chunk?: any, arg2?: any, arg3?: any): any {
      const chunkEncoding: BufferEncoding | undefined = typeof arg2 === 'string' ? (arg2 as BufferEncoding) : undefined;
      const cb: (() => void) | undefined = typeof arg2 === 'function' ? arg2 : typeof arg3 === 'function' ? arg3 : undefined;

      if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
        const buf = toBuffer(chunk, chunkEncoding);
        if (state === 'compress' && compressor) {
          compressor.write(buf);
        } else if (state === 'bypass') {
          origWrite(buf);
        } else {
          bufferedChunks.push(buf);
          bufferedLength += buf.length;
        }
      }

      if (state === 'compress' && compressor) {
        if (cb) compressor.once('end', cb);
        compressor.end();
        return res;
      }

      if (state === 'bypass') {
        ended = true;
        return origEnd(cb as any);
      }

      // Still pending at end(): decide based on full payload size + type
      if (bufferedLength >= threshold && isCompressible(res)) {
        startCompressedStream();
        if (cb && compressor) {
          compressor.once('end', cb);
        }
        compressor?.end();
        return res;
      }

      restoreUncompressed();
      ended = true;
      return origEnd(cb as any);
    } as any;

    next();
  };
}
