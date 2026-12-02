import * as fs from 'fs';
import * as path from 'path';
import sharp from 'sharp';

const IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/bmp',
  'image/tiff',
]);

const IMAGE_EXTENSIONS = /\.(jpe?g|png|webp|gif|avif|bmp|tiff)$/i;

export function isImageFile(fileName?: string, mimeType?: string): boolean {
  if (mimeType && IMAGE_MIME_TYPES.has(mimeType.toLowerCase())) {
    return true;
  }
  if (fileName && IMAGE_EXTENSIONS.test(fileName)) {
    return true;
  }
  return false;
}

export function getUploadsRoot(): string {
  return path.resolve(process.cwd(), 'uploads');
}

export interface ProcessedWebPImage {
  webpBuffer: Buffer;
  thumbnailBuffer: Buffer;
  webpFileName: string;
  thumbnailFileName: string;
  size: number;
}

/**
 * Converts an input image buffer to an optimized WebP image and generates a WebP thumbnail.
 */
export async function processImageToWebP(
  buffer: Buffer,
  baseFileName: string,
  options: {
    maxWidth?: number;
    maxHeight?: number;
    quality?: number;
    thumbWidth?: number;
    thumbHeight?: number;
  } = {},
): Promise<ProcessedWebPImage> {
  const {
    maxWidth = 1600,
    maxHeight = 1600,
    quality = 82,
    thumbWidth = 160,
    thumbHeight = 160,
  } = options;

  const baseName = baseFileName.replace(/\.[^/.]+$/, '');
  const webpFileName = `${baseName}.webp`;
  const thumbnailFileName = `thumb_${baseName}.webp`;

  const [webpBuffer, thumbnailBuffer] = await Promise.all([
    sharp(buffer)
      .rotate()
      .resize(maxWidth, maxHeight, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality })
      .toBuffer(),
    sharp(buffer)
      .rotate()
      .resize(thumbWidth, thumbHeight, { fit: 'cover', position: 'centre' })
      .webp({ quality: 75 })
      .toBuffer(),
  ]);

  return {
    webpBuffer,
    thumbnailBuffer,
    webpFileName,
    thumbnailFileName,
    size: webpBuffer.length,
  };
}

/**
 * Safely generates (and caches) a WebP thumbnail for an existing image inside uploads/.
 */
export async function getOrCreateUploadThumbnail(
  relativeSrc: string,
  width = 120,
  height = 120,
): Promise<string | null> {
  const uploadsRoot = getUploadsRoot();
  const normalizedSrc = relativeSrc.replace(/^\/+/, '');
  const stripped = normalizedSrc.startsWith('uploads/')
    ? normalizedSrc.slice('uploads/'.length)
    : normalizedSrc;

  const sourcePath = path.resolve(uploadsRoot, stripped);
  if (!sourcePath.startsWith(uploadsRoot + path.sep)) {
    return null;
  }

  if (!fs.existsSync(sourcePath) || !isImageFile(sourcePath)) {
    return null;
  }

  const safeW = Math.min(Math.max(Number(width) || 120, 32), 600);
  const safeH = Math.min(Math.max(Number(height) || 120, 32), 600);

  const thumbDir = path.join(uploadsRoot, 'thumbnails');
  if (!fs.existsSync(thumbDir)) {
    fs.mkdirSync(thumbDir, { recursive: true });
  }

  const safeSlug = stripped.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.[^/.]+$/, '');
  const thumbPath = path.join(thumbDir, `${safeSlug}_${safeW}x${safeH}.webp`);

  if (!fs.existsSync(thumbPath)) {
    await sharp(sourcePath)
      .rotate()
      .resize(safeW, safeH, { fit: 'cover', position: 'centre' })
      .webp({ quality: 75 })
      .toFile(thumbPath);
  }

  return thumbPath;
}
