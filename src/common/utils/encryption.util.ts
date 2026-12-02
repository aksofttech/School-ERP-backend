import * as crypto from 'crypto';

const CIPHER_ALGORITHM = 'aes-256-gcm';
const CIPHER_PREFIX = 'enc:v1:';
const IV_LENGTH = 12;

function resolveEncryptionKey(secretOverride?: string): Buffer {
  const rawSecret =
    secretOverride ||
    process.env.DATA_ENCRYPTION_KEY ||
    process.env.JWT_SECRET ||
    'school-erp-dev-encryption-key-change-in-prod';
  // Derive an exact 256-bit (32-byte) key via SHA-256
  return crypto.createHash('sha256').update(rawSecret).digest();
}

/**
 * Encrypts sensitive strings (e.g., parent Aadhar numbers, bank account details)
 * using AES-256-GCM authenticated encryption.
 */
export function encryptSensitiveValue(
  plaintext: string | null | undefined,
  secretOverride?: string,
): string | null {
  if (plaintext === null || plaintext === undefined) return null;
  const trimmed = String(plaintext).trim();
  if (!trimmed) return null;
  if (trimmed.startsWith(CIPHER_PREFIX)) {
    return trimmed;
  }

  const key = resolveEncryptionKey(secretOverride);
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(CIPHER_ALGORITHM, key, iv);
  const encrypted = Buffer.concat([
    cipher.update(trimmed, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return `${CIPHER_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts AES-256-GCM encrypted strings.
 * Throws if ciphertext has been tampered with or encrypted with a different key.
 */
export function decryptSensitiveValue(
  payload: string | null | undefined,
  secretOverride?: string,
): string | null {
  if (payload === null || payload === undefined) return null;
  const trimmed = String(payload).trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith(CIPHER_PREFIX)) {
    return trimmed;
  }

  const rawBody = trimmed.slice(CIPHER_PREFIX.length);
  const parts = rawBody.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted payload format');
  }

  const [ivHex, tagHex, dataHex] = parts;
  const key = resolveEncryptionKey(secretOverride);
  const decipher = crypto.createDecipheriv(
    CIPHER_ALGORITHM,
    key,
    Buffer.from(ivHex, 'hex'),
  );
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));

  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]);

  return decrypted.toString('utf8');
}

/**
 * Masks sensitive identifiers for safe UI display (e.g. XXXXXXXX9012).
 */
export function maskSensitiveValue(
  plaintext: string | null | undefined,
  visibleTail = 4,
): string | null {
  if (!plaintext) return null;
  const clean = String(plaintext).replace(/\s+/g, '');
  if (!clean) return null;
  if (clean.length <= visibleTail) {
    return '*'.repeat(clean.length);
  }
  const maskedLen = clean.length - visibleTail;
  return `${'X'.repeat(maskedLen)}${clean.slice(-visibleTail)}`;
}

export function isEncryptedValue(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(CIPHER_PREFIX);
}
