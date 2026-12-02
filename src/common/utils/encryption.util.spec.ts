import {
  decryptSensitiveValue,
  encryptSensitiveValue,
  isEncryptedValue,
  maskSensitiveValue,
} from './encryption.util';

describe('AES-256-GCM Sensitive Data Encryption Util', () => {
  it('encrypts and decrypts Aadhar and bank account numbers accurately', () => {
    const aadhar = '123456789012';
    const bankAccount = '30981234567890';

    const encryptedAadhar = encryptSensitiveValue(aadhar);
    const encryptedBank = encryptSensitiveValue(bankAccount);

    expect(encryptedAadhar).not.toBe(aadhar);
    expect(isEncryptedValue(encryptedAadhar)).toBe(true);
    expect(isEncryptedValue(encryptedBank)).toBe(true);

    expect(decryptSensitiveValue(encryptedAadhar)).toBe(aadhar);
    expect(decryptSensitiveValue(encryptedBank)).toBe(bankAccount);
  });

  it('uses random IV so repeated encryption yields distinct ciphertexts', () => {
    const first = encryptSensitiveValue('999988887777');
    const second = encryptSensitiveValue('999988887777');
    expect(first).not.toBe(second);
    expect(decryptSensitiveValue(first)).toBe('999988887777');
    expect(decryptSensitiveValue(second)).toBe('999988887777');
  });

  it('throws when encrypted payload or auth tag is tampered with', () => {
    const cipher = encryptSensitiveValue('HDFC0001234')!;
    const corrupted = `${cipher.slice(0, -2)}ff`;
    expect(() => decryptSensitiveValue(corrupted)).toThrow();
  });

  it('throws when decrypting with a wrong encryption key', () => {
    const cipher = encryptSensitiveValue('SecretBank123', 'key-one');
    expect(() => decryptSensitiveValue(cipher, 'key-two')).toThrow();
  });

  it('is idempotent on already encrypted values and handles empty inputs', () => {
    const cipher = encryptSensitiveValue('123412341234');
    expect(encryptSensitiveValue(cipher)).toBe(cipher);
    expect(encryptSensitiveValue(null)).toBeNull();
    expect(encryptSensitiveValue('   ')).toBeNull();
    expect(decryptSensitiveValue(null)).toBeNull();
  });

  it('masks sensitive numbers leaving only last 4 digits visible', () => {
    expect(maskSensitiveValue('123456789012', 4)).toBe('XXXXXXXX9012');
    expect(maskSensitiveValue('1234 5678 9012', 4)).toBe('XXXXXXXX9012');
    expect(maskSensitiveValue('123', 4)).toBe('***');
    expect(maskSensitiveValue(null)).toBeNull();
  });
});
