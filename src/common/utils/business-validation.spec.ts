import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  ensureUniqueSchoolPhone,
  ensureUniqueUserPhone,
  validateStudentDates,
} from './business-validation';

describe('business-validation', () => {
  describe('validateStudentDates', () => {
    it('accepts a past DOB and an admissionDate strictly after DOB', () => {
      const result = validateStudentDates('2012-05-14', '2025-04-01');
      expect(result.dobDate).toBeInstanceOf(Date);
      expect(result.admissionDate).toBeInstanceOf(Date);
    });

    it('rejects future date of birth', () => {
      const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      expect(() => validateStudentDates(tomorrow)).toThrow(BadRequestException);
    });

    it('rejects admissionDate on or before DOB', () => {
      expect(() =>
        validateStudentDates('2012-05-14', '2012-05-14'),
      ).toThrow(BadRequestException);

      expect(() =>
        validateStudentDates('2012-05-14', '2010-01-01'),
      ).toThrow(BadRequestException);
    });
  });

  describe('ensureUniqueUserPhone', () => {
    it('skips DB lookup when phone is empty', async () => {
      const findFirst = jest.fn();
      await ensureUniqueUserPhone({ user: { findFirst } }, '   ');
      expect(findFirst).not.toHaveBeenCalled();
    });

    it('throws ConflictException when duplicate phone exists', async () => {
      const findFirst = jest.fn().mockResolvedValue({ id: 'user-2' });
      await expect(
        ensureUniqueUserPhone({ user: { findFirst } }, '+91 9876543210'),
      ).rejects.toThrow(ConflictException);
      expect(findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            phone: { in: ['+91 9876543210', '919876543210', '9876543210'] },
          }),
        }),
      );
    });
  });

  describe('ensureUniqueSchoolPhone', () => {
    it('throws ConflictException when school phone already exists', async () => {
      const findFirst = jest.fn().mockResolvedValue({ id: 'school-1' });
      await expect(
        ensureUniqueSchoolPhone({ school: { findFirst } }, '9876543210', 'school-2'),
      ).rejects.toThrow(ConflictException);
    });
  });
});
