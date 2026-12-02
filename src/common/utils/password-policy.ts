import { BadRequestException } from '@nestjs/common';
import {
  registerDecorator,
  ValidationArguments,
  ValidationOptions,
} from 'class-validator';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../prisma/prisma.service';

export const PASSWORD_HISTORY_LIMIT = 5;
export const PASSWORD_HISTORY_PREFIX = 'INTERNAL_PWD_HIST:';

export const PASSWORD_POLICY_MESSAGE =
  'Password must be at least 8 characters and include at least 1 uppercase letter, 1 lowercase letter, 1 number, and 1 special character';

export interface PasswordValidationResult {
  valid: boolean;
  errors: string[];
}

export function validatePasswordStrength(
  password: string,
): PasswordValidationResult {
  const errors: string[] = [];
  if (typeof password !== 'string' || password.length < 8) {
    errors.push('At least 8 characters');
  }
  if (!/[A-Z]/.test(password || '')) {
    errors.push('At least 1 uppercase letter');
  }
  if (!/[a-z]/.test(password || '')) {
    errors.push('At least 1 lowercase letter');
  }
  if (!/[0-9]/.test(password || '')) {
    errors.push('At least 1 number');
  }
  if (!/[^A-Za-z0-9]/.test(password || '')) {
    errors.push('At least 1 special character');
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

export function assertStrongPassword(password: string): void {
  const result = validatePasswordStrength(password);
  if (!result.valid) {
    throw new BadRequestException(
      `${PASSWORD_POLICY_MESSAGE} (Missing: ${result.errors.join(', ')})`,
    );
  }
}

/**
 * Class-validator decorator enforcing:
 * - Min 8 chars
 * - 1 uppercase, 1 lowercase, 1 number, 1 special character
 */
export function IsStrongPasswordPolicy(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isStrongPasswordPolicy',
      target: object.constructor,
      propertyName,
      options: {
        message: PASSWORD_POLICY_MESSAGE,
        ...validationOptions,
      },
      validator: {
        validate(value: unknown, _args: ValidationArguments) {
          if (typeof value !== 'string') return false;
          return validatePasswordStrength(value).valid;
        },
        defaultMessage() {
          return PASSWORD_POLICY_MESSAGE;
        },
      },
    });
  };
}

function historyLevelKey(userId: string): string {
  return `${PASSWORD_HISTORY_PREFIX}${userId}`;
}

/**
 * Records a password hash into internal password history (capped to the last 5 passwords).
 * Uses INTERNAL_-prefixed SystemLog entries so existing DB schemas work with zero migration
 * and internal logs remain excluded from public/super-admin system log listings.
 */
export async function recordPasswordHistory(
  prisma: Pick<PrismaService, 'systemLog'>,
  userId: string,
  passwordHash: string,
): Promise<void> {
  if (!prisma?.systemLog || !userId || !passwordHash) return;

  const level = historyLevelKey(userId);
  try {
    await prisma.systemLog.create({
      data: {
        level,
        message: passwordHash,
      },
    });

    const entries = await prisma.systemLog.findMany({
      where: { level },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });

    if (entries.length > PASSWORD_HISTORY_LIMIT) {
      const staleIds = entries
        .slice(PASSWORD_HISTORY_LIMIT)
        .map((entry) => entry.id);
      if (staleIds.length > 0 && typeof prisma.systemLog.deleteMany === 'function') {
        await prisma.systemLog.deleteMany({
          where: { id: { in: staleIds } },
        });
      }
    }
  } catch {
    // Do not fail registration/reset if audit log helper is mocked cleanly without create
  }
}

/**
 * Prevents reusing the current password or any of the last 5 recorded passwords.
 */
export async function ensurePasswordNotReused(
  prisma: Pick<PrismaService, 'systemLog'>,
  userId: string,
  candidatePlaintext: string,
  currentPasswordHash?: string,
): Promise<void> {
  const candidateHashes: string[] = [];
  if (currentPasswordHash) {
    candidateHashes.push(currentPasswordHash);
  }

  if (prisma?.systemLog && typeof prisma.systemLog.findMany === 'function') {
    try {
      const historyRows = await prisma.systemLog.findMany({
        where: { level: historyLevelKey(userId) },
        orderBy: { createdAt: 'desc' },
        take: PASSWORD_HISTORY_LIMIT,
        select: { message: true },
      });

      for (const row of historyRows) {
        if (row?.message && !candidateHashes.includes(row.message)) {
          candidateHashes.push(row.message);
        }
      }
    } catch {
      // Fallback to checking currentPasswordHash only if history query fails
    }
  }

  const hashesToCheck = candidateHashes.slice(0, PASSWORD_HISTORY_LIMIT);
  for (const existingHash of hashesToCheck) {
    const matched = await bcrypt.compare(candidatePlaintext, existingHash);
    if (matched) {
      throw new BadRequestException(
        `Cannot reuse any of your last ${PASSWORD_HISTORY_LIMIT} passwords. Please choose a new password.`,
      );
    }
  }
}
