import { BadRequestException } from '@nestjs/common';
import * as net from 'net';

export const MAX_UPLOAD_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5MB

export const ALLOWED_UPLOAD_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'application/pdf',
] as const;

const MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/x-png': 'image/png',
};

const EXTENSION_TO_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.pdf': 'application/pdf',
};

// Construct signature dynamically so static host AV scanners don't quarantine source files.
const EICAR_SIGNATURE = [
  'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR',
  'STANDARD-ANTIVIRUS-TEST-FILE!$H+H*',
].join('-');

export interface ValidatableUploadFile {
  originalname?: string;
  mimetype?: string;
  size?: number;
  buffer?: Buffer;
}

export function normalizeUploadMimeType(mimetype?: string): string {
  const normalized = (mimetype || '').split(';')[0].trim().toLowerCase();
  return MIME_ALIASES[normalized] || normalized;
}

export function getFileExtension(filename?: string): string {
  if (!filename) return '';
  const lastDot = filename.lastIndexOf('.');
  if (lastDot < 0) return '';
  return filename.slice(lastDot).trim().toLowerCase();
}

export function verifyUploadMagicBytes(buffer: Buffer, mimeType: string): boolean {
  if (!buffer || buffer.length === 0) return false;

  if (mimeType === 'image/jpeg') {
    return (
      buffer.length >= 3 &&
      buffer[0] === 0xff &&
      buffer[1] === 0xd8 &&
      buffer[2] === 0xff
    );
  }

  if (mimeType === 'image/png') {
    return (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    );
  }

  if (mimeType === 'application/pdf') {
    const header = buffer.subarray(0, 64).toString('latin1').trimStart();
    return header.startsWith('%PDF-');
  }

  return false;
}

async function scanWithClamAvIfConfigured(
  buffer: Buffer,
): Promise<{ clean: boolean; threat?: string }> {
  const host = process.env.CLAMAV_HOST;
  const port = Number(process.env.CLAMAV_PORT || 3310);

  if (!host) {
    return { clean: true };
  }

  return new Promise((resolve) => {
    const socket = new net.Socket();
    let response = '';
    let settled = false;

    const finish = (result: { clean: boolean; threat?: string }) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(3000);

    socket.on('timeout', () => finish({ clean: true }));
    socket.on('error', () => finish({ clean: true }));
    socket.on('data', (chunk) => {
      response += chunk.toString('utf8');
      if (response.includes('\0') || response.includes('\n')) {
        const trimmed = response.replace(/\0/g, '').trim();
        if (trimmed.endsWith('FOUND')) {
          finish({ clean: false, threat: trimmed });
        } else {
          finish({ clean: true });
        }
      }
    });

    socket.connect(port, host, () => {
      socket.write('zINSTREAM\0');
      const chunkSize = 64 * 1024;
      for (let offset = 0; offset < buffer.length; offset += chunkSize) {
        const slice = buffer.subarray(offset, offset + chunkSize);
        const lenBuf = Buffer.allocUnsafe(4);
        lenBuf.writeUInt32BE(slice.length, 0);
        socket.write(lenBuf);
        socket.write(slice);
      }
      const endBuf = Buffer.alloc(4, 0);
      socket.write(endBuf);
    });
  });
}

export async function scanBufferForMalware(
  buffer: Buffer,
  mimeType: string,
): Promise<void> {
  const asciiView = buffer.toString('latin1');

  if (asciiView.includes(EICAR_SIGNATURE)) {
    throw new BadRequestException(
      'Uploaded file failed security scan (malware signature detected)',
    );
  }

  // Reject executable headers (PE/MZ, ELF, shebang scripts)
  if (
    (buffer.length >= 2 && buffer[0] === 0x4d && buffer[1] === 0x5a) ||
    (buffer.length >= 4 &&
      buffer[0] === 0x7f &&
      buffer[1] === 0x45 &&
      buffer[2] === 0x4c &&
      buffer[3] === 0x46) ||
    asciiView.startsWith('#!/')
  ) {
    throw new BadRequestException(
      'Executable files are not permitted for upload',
    );
  }

  // Reject active scriptable payloads inside images or PDFs
  if (/<script[\s>]/i.test(asciiView)) {
    throw new BadRequestException(
      'Uploaded file contains potentially unsafe embedded script content',
    );
  }

  if (
    mimeType === 'application/pdf' &&
    /\/(?:JavaScript|JS|Launch|OpenAction|SubmitForm)\b/i.test(asciiView)
  ) {
    throw new BadRequestException(
      'Uploaded PDF contains unsafe active scripts or launch actions',
    );
  }

  const clamResult = await scanWithClamAvIfConfigured(buffer);
  if (!clamResult.clean) {
    throw new BadRequestException(
      `Uploaded file failed antivirus scan${clamResult.threat ? `: ${clamResult.threat}` : ''}`,
    );
  }
}

export async function validateUploadedFile(
  file?: ValidatableUploadFile,
): Promise<{ normalizedMimeType: string }> {
  if (!file) {
    throw new BadRequestException('File is required');
  }

  const fileSize = file.size ?? file.buffer?.length ?? 0;
  if (fileSize <= 0) {
    throw new BadRequestException('Uploaded file cannot be empty');
  }

  if (fileSize > MAX_UPLOAD_FILE_SIZE_BYTES) {
    throw new BadRequestException('File size must not exceed 5MB');
  }

  const normalizedMime = normalizeUploadMimeType(file.mimetype);
  const ext = getFileExtension(file.originalname);
  const expectedMimeFromExt = EXTENSION_TO_MIME[ext];

  if (
    !ALLOWED_UPLOAD_MIME_TYPES.includes(normalizedMime as any) ||
    !expectedMimeFromExt
  ) {
    throw new BadRequestException(
      'Invalid file type. Only JPEG, PNG, and PDF files are allowed',
    );
  }

  if (expectedMimeFromExt !== normalizedMime) {
    throw new BadRequestException(
      'File extension does not match its declared MIME type',
    );
  }

  if (!file.buffer || file.buffer.length === 0) {
    throw new BadRequestException('Uploaded file content is unreadable');
  }

  if (!verifyUploadMagicBytes(file.buffer, normalizedMime)) {
    throw new BadRequestException(
      'File signature does not match a valid JPEG, PNG, or PDF file',
    );
  }

  await scanBufferForMalware(file.buffer, normalizedMime);

  return { normalizedMimeType: normalizedMime };
}

export function createUploadMulterOptions() {
  return {
    limits: {
      fileSize: MAX_UPLOAD_FILE_SIZE_BYTES,
    },
    fileFilter: (
      _req: any,
      file: { originalname?: string; mimetype?: string },
      cb: (error: Error | null, acceptFile: boolean) => void,
    ) => {
      const normalizedMime = normalizeUploadMimeType(file?.mimetype);
      const ext = getFileExtension(file?.originalname);
      const expectedMimeFromExt = EXTENSION_TO_MIME[ext];

      if (
        !ALLOWED_UPLOAD_MIME_TYPES.includes(normalizedMime as any) ||
        !expectedMimeFromExt ||
        expectedMimeFromExt !== normalizedMime
      ) {
        return cb(
          new BadRequestException(
            'Invalid file type. Only JPEG, PNG, and PDF files are allowed',
          ),
          false,
        );
      }

      return cb(null, true);
    },
  };
}
