import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as AWS from 'aws-sdk';
import * as fs from 'fs';

export interface R2UploadOptions {
  cacheControl?: string;
  contentDisposition?: string;
  metadata?: Record<string, string>;
  expiresIn?: number;
}

export interface R2UploadResult {
  key: string;
  url: string;
  publicUrl: string | null;
  etag?: string;
  size: number;
}

export interface R2StorageStatus {
  enabled: boolean;
  provider: 'cloudflare-r2' | 'local-disk';
  bucket: string | null;
  endpoint: string | null;
  region: string;
  publicUrlConfigured: boolean;
}

function cleanValue(val?: string | null): string {
  return typeof val === 'string' ? val.trim() : '';
}

function isPlaceholder(val: string): boolean {
  const lower = val.toLowerCase();
  return (
    !val ||
    lower === 'undefined' ||
    lower === 'null' ||
    lower.includes('your-') ||
    lower.includes('<account') ||
    lower.includes('replace_me')
  );
}

@Injectable()
export class R2StorageService {
  private readonly logger = new Logger(R2StorageService.name);
  private readonly client: AWS.S3 | null;
  private readonly bucket: string;
  private readonly endpoint: string;
  private readonly region: string;
  private readonly publicUrl: string;
  private readonly defaultSignedUrlExpiresSeconds: number;
  private readonly enabled: boolean;

  constructor(
    @Optional() private readonly configService?: ConfigService,
    @Optional() injectedClient?: AWS.S3,
  ) {
    const getCfg = (key: string): string => {
      if (!this.configService) {
        return cleanValue(process.env[key]);
      }
      const fromConfig = cleanValue(this.configService.get<string>(key));
      if (fromConfig) {
        return fromConfig;
      }
      const fromInternal = (
        this.configService as unknown as {
          getFromInternalConfig?: (k: string) => unknown;
        }
      ).getFromInternalConfig?.(key);
      if (typeof fromInternal === 'string' || typeof fromInternal === 'number') {
        return cleanValue(String(fromInternal));
      }
      return '';
    };

    const accountId =
      getCfg('R2_ACCOUNT_ID') ||
      getCfg('CLOUDFLARE_ACCOUNT_ID') ||
      getCfg('aws.r2AccountId');

    const endpoint =
      getCfg('R2_ENDPOINT') ||
      getCfg('CLOUDFLARE_R2_ENDPOINT') ||
      getCfg('AWS_S3_ENDPOINT') ||
      getCfg('aws.s3Endpoint') ||
      (!isPlaceholder(accountId)
        ? `https://${accountId}.r2.cloudflarestorage.com`
        : '');

    const accessKeyId =
      getCfg('R2_ACCESS_KEY_ID') ||
      getCfg('AWS_ACCESS_KEY_ID') ||
      getCfg('aws.accessKeyId');

    const secretAccessKey =
      getCfg('R2_SECRET_ACCESS_KEY') ||
      getCfg('AWS_SECRET_ACCESS_KEY') ||
      getCfg('aws.secretAccessKey');

    const bucket =
      getCfg('R2_BUCKET') ||
      getCfg('R2_BUCKET_NAME') ||
      getCfg('AWS_S3_BUCKET') ||
      getCfg('AWS_S3_BUCKET_NAME') ||
      getCfg('aws.s3Bucket');

    const publicUrl = (
      getCfg('R2_PUBLIC_URL') ||
      getCfg('CLOUDFLARE_R2_PUBLIC_URL') ||
      getCfg('aws.r2PublicUrl')
    ).replace(/\/+$/, '');

    const region =
      getCfg('R2_REGION') ||
      (endpoint ? 'auto' : getCfg('AWS_REGION') || 'auto');

    this.endpoint = endpoint;
    this.bucket = bucket;
    this.region = region;
    this.publicUrl = publicUrl;
    this.defaultSignedUrlExpiresSeconds =
      Number(
        getCfg('R2_SIGNED_URL_EXPIRES_SECONDS') ||
          getCfg('aws.signedUrlExpiresSeconds'),
      ) || 3600;

    const configured =
      !isPlaceholder(endpoint) &&
      !isPlaceholder(accessKeyId) &&
      !isPlaceholder(secretAccessKey) &&
      !isPlaceholder(bucket);

    if (injectedClient && !isPlaceholder(bucket)) {
      this.client = injectedClient;
      this.enabled = true;
    } else if (configured) {
      this.client = new AWS.S3({
        endpoint,
        accessKeyId,
        secretAccessKey,
        region,
        signatureVersion: 'v4',
        s3ForcePathStyle: true,
      });
      this.enabled = true;
      this.logger.log(
        `Cloudflare R2 storage active (bucket=${bucket}, endpoint=${endpoint})`,
      );
    } else {
      this.client = null;
      this.enabled = false;
      this.logger.warn(
        'Cloudflare R2 credentials not configured; using local uploads/ fallback storage.',
      );
    }
  }

  isEnabled(): boolean {
    return this.enabled && Boolean(this.client);
  }

  getStatus(): R2StorageStatus {
    return {
      enabled: this.isEnabled(),
      provider: this.isEnabled() ? 'cloudflare-r2' : 'local-disk',
      bucket: this.bucket || null,
      endpoint: this.endpoint || null,
      region: this.region,
      publicUrlConfigured: Boolean(this.publicUrl),
    };
  }

  normalizeKey(rawKey: string): string {
    const cleaned = String(rawKey || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');
    const segments = cleaned
      .split('/')
      .filter((seg) => seg && seg !== '.' && seg !== '..');
    return segments.join('/');
  }

  /**
   * Distinguishes multi-segment R2 object keys (e.g. "schools/s1/documents/a.pdf")
   * from legacy bare local filenames stored in Document.s3Key.
   */
  isStructuredObjectKey(value?: string | null): boolean {
    if (!value) return false;
    return this.normalizeKey(value).includes('/');
  }

  getPublicUrl(rawKey: string): string | null {
    if (!this.publicUrl) return null;
    const key = this.normalizeKey(rawKey);
    if (!key) return null;
    return `${this.publicUrl}/${key}`;
  }

  async uploadBuffer(
    rawKey: string,
    buffer: Buffer,
    contentType: string,
    options: R2UploadOptions = {},
  ): Promise<R2UploadResult> {
    if (!this.client || !this.enabled) {
      throw new Error('Cloudflare R2 storage is not configured');
    }

    const key = this.normalizeKey(rawKey);
    if (!key) {
      throw new Error('R2 object key must not be empty');
    }

    const params: AWS.S3.PutObjectRequest = {
      Bucket: this.bucket,
      Key: key,
      Body: buffer,
      ContentType: contentType || 'application/octet-stream',
      ...(options.cacheControl ? { CacheControl: options.cacheControl } : {}),
      ...(options.contentDisposition
        ? { ContentDisposition: options.contentDisposition }
        : {}),
      ...(options.metadata ? { Metadata: options.metadata } : {}),
    };

    const uploaded = await this.client.upload(params).promise();
    const publicUrl = this.getPublicUrl(key);
    const url =
      publicUrl ||
      (await this.getSignedDownloadUrl(key, {
        expiresIn: options.expiresIn,
      }));

    return {
      key,
      url,
      publicUrl,
      etag: uploaded?.ETag,
      size: buffer.length,
    };
  }

  async uploadFile(
    rawKey: string,
    filePath: string,
    contentType: string,
    options: R2UploadOptions = {},
  ): Promise<R2UploadResult> {
    if (!this.client || !this.enabled) {
      throw new Error('Cloudflare R2 storage is not configured');
    }

    const key = this.normalizeKey(rawKey);
    if (!key) {
      throw new Error('R2 object key must not be empty');
    }

    const stat = await fs.promises.stat(filePath);
    const stream = fs.createReadStream(filePath);

    try {
      const params: AWS.S3.PutObjectRequest = {
        Bucket: this.bucket,
        Key: key,
        Body: stream,
        ContentType: contentType || 'application/octet-stream',
        ...(options.cacheControl ? { CacheControl: options.cacheControl } : {}),
        ...(options.contentDisposition
          ? { ContentDisposition: options.contentDisposition }
          : {}),
        ...(options.metadata ? { Metadata: options.metadata } : {}),
      };

      const uploaded = await this.client.upload(params).promise();
      const publicUrl = this.getPublicUrl(key);
      const url =
        publicUrl ||
        (await this.getSignedDownloadUrl(key, {
          expiresIn: options.expiresIn,
        }));

      return {
        key,
        url,
        publicUrl,
        etag: uploaded?.ETag,
        size: stat.size,
      };
    } finally {
      stream.destroy();
    }
  }

  async getObjectBuffer(rawKey: string): Promise<Buffer | null> {
    if (!this.client || !this.enabled) {
      return null;
    }

    const key = this.normalizeKey(rawKey);
    if (!key) return null;

    try {
      const res = await this.client
        .getObject({
          Bucket: this.bucket,
          Key: key,
        })
        .promise();

      if (!res?.Body) return null;
      if (Buffer.isBuffer(res.Body)) return res.Body;
      if (typeof res.Body === 'string') return Buffer.from(res.Body);
      if (res.Body instanceof Uint8Array) return Buffer.from(res.Body);
      return Buffer.from(res.Body as any);
    } catch (err: any) {
      const statusCode = err?.statusCode;
      const code = err?.code;
      if (statusCode === 404 || code === 'NoSuchKey' || code === 'NotFound') {
        return null;
      }
      throw err;
    }
  }

  async exists(rawKey: string): Promise<boolean> {
    if (!this.client || !this.enabled) {
      return false;
    }

    const key = this.normalizeKey(rawKey);
    if (!key) return false;

    try {
      await this.client
        .headObject({
          Bucket: this.bucket,
          Key: key,
        })
        .promise();
      return true;
    } catch (err: any) {
      const statusCode = err?.statusCode;
      const code = err?.code;
      if (statusCode === 404 || code === 'NoSuchKey' || code === 'NotFound') {
        return false;
      }
      throw err;
    }
  }

  async deleteObject(rawKey: string): Promise<void> {
    if (!this.client || !this.enabled) {
      return;
    }

    const key = this.normalizeKey(rawKey);
    if (!key) return;

    try {
      await this.client
        .deleteObject({
          Bucket: this.bucket,
          Key: key,
        })
        .promise();
    } catch (err: any) {
      if (err?.statusCode === 404 || err?.code === 'NoSuchKey') {
        return;
      }
      throw err;
    }
  }

  async getSignedDownloadUrl(
    rawKey: string,
    options: {
      expiresIn?: number;
      fileName?: string;
      inline?: boolean;
      contentType?: string;
    } = {},
  ): Promise<string> {
    if (!this.client || !this.enabled) {
      throw new Error('Cloudflare R2 storage is not configured');
    }

    const key = this.normalizeKey(rawKey);
    const expires = options.expiresIn ?? this.defaultSignedUrlExpiresSeconds;

    const params: Record<string, any> = {
      Bucket: this.bucket,
      Key: key,
      Expires: expires,
    };

    if (options.fileName) {
      const safeName = options.fileName.replace(/["\r\n]/g, '_');
      params.ResponseContentDisposition = `${
        options.inline ? 'inline' : 'attachment'
      }; filename="${safeName}"`;
    }

    if (options.contentType) {
      params.ResponseContentType = options.contentType;
    }

    return this.client.getSignedUrlPromise('getObject', params);
  }

  async resolveAccessibleUrl(
    rawKey: string,
    options: {
      expiresIn?: number;
      fileName?: string;
      inline?: boolean;
      contentType?: string;
    } = {},
  ): Promise<string | null> {
    if (!this.isEnabled()) return null;
    const key = this.normalizeKey(rawKey);
    if (!key) return null;

    // Explicit attachment downloads or custom content dispositions use presigned URLs
    if (options.fileName && !options.inline) {
      return this.getSignedDownloadUrl(key, options);
    }

    const publicUrl = this.getPublicUrl(key);
    if (publicUrl) {
      return publicUrl;
    }

    return this.getSignedDownloadUrl(key, options);
  }

  async ping(): Promise<{ connected: boolean; latencyMs: number; detail: string }> {
    if (!this.isEnabled() || !this.client) {
      return {
        connected: false,
        latencyMs: 0,
        detail: 'Local / Uploads fallback active (R2 env vars not configured)',
      };
    }

    const start = Date.now();
    try {
      await this.client.headBucket({ Bucket: this.bucket }).promise();
      const latencyMs = Math.max(1, Date.now() - start);
      return {
        connected: true,
        latencyMs,
        detail: `Cloudflare R2 connected (bucket: ${this.bucket}, ${latencyMs}ms)`,
      };
    } catch (err: any) {
      const latencyMs = Math.max(1, Date.now() - start);
      return {
        connected: false,
        latencyMs,
        detail: `Cloudflare R2 check failed: ${err?.message || 'Unknown error'}`,
      };
    }
  }
}
