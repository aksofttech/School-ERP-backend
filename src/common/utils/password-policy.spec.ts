import { BadRequestException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import {
  assertStrongPassword,
  ensurePasswordNotReused,
  PASSWORD_HISTORY_LIMIT,
  recordPasswordHistory,
  validatePasswordStrength,
} from './password-policy';

describe('Password Policy & Last-5 History Enforcement', () => {
  it('validates complexity requirements (min 8 chars, upper, lower, digit, special)', () => {
    expect(validatePasswordStrength('Strong@123').valid).toBe(true);
    expect(validatePasswordStrength('weak').valid).toBe(false);
    expect(validatePasswordStrength('alllower1!').valid).toBe(false);
    expect(validatePasswordStrength('ALLUPPER1!').valid).toBe(false);
    expect(validatePasswordStrength('NoNumber!!').valid).toBe(false);
    expect(validatePasswordStrength('NoSpecial123').valid).toBe(false);
  });

  it('throws BadRequestException with clear requirements on weak password', () => {
    expect(() => assertStrongPassword('abc123')).toThrow(BadRequestException);
  });

  it('prevents reusing current password or any of the last 5 historical passwords', async () => {
    const hashes = await Promise.all([
      bcrypt.hash('OldPass@1', 4),
      bcrypt.hash('OldPass@2', 4),
      bcrypt.hash('OldPass@3', 4),
      bcrypt.hash('OldPass@4', 4),
      bcrypt.hash('OldPass@5', 4),
    ]);

    const prismaMock = {
      systemLog: {
        findMany: jest.fn().mockResolvedValue(
          hashes.slice(0, PASSWORD_HISTORY_LIMIT).map((h) => ({ message: h })),
        ),
        create: jest.fn(),
        deleteMany: jest.fn(),
      },
    } as any;

    await expect(
      ensurePasswordNotReused(prismaMock, 'user-1', 'OldPass@3'),
    ).rejects.toThrow(BadRequestException);

    await expect(
      ensurePasswordNotReused(prismaMock, 'user-1', 'FreshPass@99', hashes[0]),
    ).resolves.toBeUndefined();
  });

  it('trims password history entries older than 5 records', async () => {
    const createMock = jest.fn().mockResolvedValue({ id: 'log-new' });
    const findManyMock = jest.fn().mockResolvedValue([
      { id: '1' },
      { id: '2' },
      { id: '3' },
      { id: '4' },
      { id: '5' },
      { id: '6' },
      { id: '7' },
    ]);
    const deleteManyMock = jest.fn().mockResolvedValue({ count: 2 });

    await recordPasswordHistory(
      {
        systemLog: {
          create: createMock,
          findMany: findManyMock,
          deleteMany: deleteManyMock,
        },
      } as any,
      'user-1',
      '$2b$10$hash',
    );

    expect(createMock).toHaveBeenCalledTimes(1);
    expect(deleteManyMock).toHaveBeenCalledWith({
      where: { id: { in: ['6', '7'] } },
    });
  });
});
