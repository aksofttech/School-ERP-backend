import { BadRequestException, ConflictException } from '@nestjs/common';

export function buildPhoneLookupCandidates(phone?: string | null): string[] {
  if (!phone) return [];
  const trimmed = phone.trim();
  if (!trimmed) return [];

  const candidates = new Set<string>([trimmed]);
  const digitsOnly = trimmed.replace(/\D/g, '');
  if (digitsOnly) {
    candidates.add(digitsOnly);
    if (digitsOnly.length > 10) {
      candidates.add(digitsOnly.slice(-10));
    }
  }
  return Array.from(candidates);
}

export async function ensureUniqueUserPhone(
  prisma: any,
  phone?: string | null,
  excludeUserId?: string,
  entityLabel = 'User',
): Promise<void> {
  const candidates = buildPhoneLookupCandidates(phone);
  if (candidates.length === 0) return;

  const existingUser = await prisma.user.findFirst({
    where: {
      phone: { in: candidates },
      ...(excludeUserId ? { id: { not: excludeUserId } } : {}),
    },
    select: { id: true },
  });

  if (existingUser) {
    throw new ConflictException(
      `${entityLabel} with this phone number already exists`,
    );
  }
}

export async function ensureUniqueSchoolPhone(
  prisma: any,
  phone?: string | null,
  excludeSchoolId?: string,
): Promise<void> {
  const candidates = buildPhoneLookupCandidates(phone);
  if (candidates.length === 0) return;

  const existingSchool = await prisma.school.findFirst({
    where: {
      phone: { in: candidates },
      ...(excludeSchoolId ? { id: { not: excludeSchoolId } } : {}),
    },
    select: { id: true },
  });

  if (existingSchool) {
    throw new ConflictException('School with this phone number already exists');
  }
}

export function validateStudentDates(
  dobInput?: string | Date,
  admissionDateInput?: string | Date,
): { dobDate?: Date; admissionDate?: Date } {
  let dobDate: Date | undefined;
  let admissionDate: Date | undefined;

  if (dobInput !== undefined && dobInput !== null && dobInput !== '') {
    dobDate = dobInput instanceof Date ? dobInput : new Date(dobInput);
    if (Number.isNaN(dobDate.getTime())) {
      throw new BadRequestException('Invalid date of birth');
    }

    const now = new Date();
    if (dobDate >= now) {
      throw new BadRequestException('Date of birth must be in the past');
    }
    if (dobDate.getFullYear() < 1900) {
      throw new BadRequestException('Date of birth must be after 1900');
    }
  }

  if (
    admissionDateInput !== undefined &&
    admissionDateInput !== null &&
    admissionDateInput !== ''
  ) {
    admissionDate =
      admissionDateInput instanceof Date
        ? admissionDateInput
        : new Date(admissionDateInput);
    if (Number.isNaN(admissionDate.getTime())) {
      throw new BadRequestException('Invalid admission date');
    }
  }

  if (dobDate && admissionDate && admissionDate <= dobDate) {
    throw new BadRequestException(
      'Admission date must be after date of birth',
    );
  }

  return { dobDate, admissionDate };
}
