import { ForbiddenException } from '@nestjs/common';
import { Role } from '@prisma/client';
import { FeesService } from '../fees/fees.service';
import { StudentsService } from '../students/students.service';
import { ParentsService } from '../parents/parents.service';
import { isEncryptedValue } from './utils/encryption.util';

describe('Role-Based Access Control (RBAC) & Sensitive Encryption Flows', () => {
  const cacheStub = {
    getOrSet: jest.fn((_k: string, fn: () => Promise<any>) => fn()),
    delByPrefix: jest.fn().mockResolvedValue(undefined),
  } as any;

  it('FeesService isolates parent access strictly to linked child invoices', async () => {
    const prismaMock = {
      fee: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'fee-1',
          studentId: 'student-other',
          amount: 5000,
          dueDate: new Date('2027-01-01'),
          status: 'PENDING',
          student: { schoolId: 'school-1' },
        }),
      },
      parent: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'parent-1',
          students: [{ id: 'student-own' }],
        }),
      },
    } as any;

    const feesService = new FeesService(prismaMock, cacheStub);

    await expect(
      feesService.findOne('fee-1', {
        userId: 'u-parent-1',
        role: Role.PARENT,
        schoolId: 'school-1',
      }),
    ).rejects.toThrow(ForbiddenException);

    // Sibling / linked student invoice succeeds
    prismaMock.fee.findUnique.mockResolvedValueOnce({
      id: 'fee-own',
      studentId: 'student-own',
      amount: 5000,
      dueDate: new Date('2027-01-01'),
      status: 'PENDING',
      student: { schoolId: 'school-1' },
    });

    const ownFee = await feesService.findOne('fee-own', {
      userId: 'u-parent-1',
      role: Role.PARENT,
      schoolId: 'school-1',
    });
    expect(ownFee.id).toBe('fee-own');
  });

  it('StudentsService isolates students by school and self-ownership', async () => {
    const prismaMock = {
      student: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'stu-1',
          userId: 'u-stu-1',
          schoolId: 'school-A',
        }),
      },
      class: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'cls-other',
          name: 'Class 9',
          schoolId: 'school-B',
        }),
      },
    } as any;

    const studentsService = new StudentsService(prismaMock, cacheStub);

    // Different student denied
    await expect(
      studentsService.findOne('stu-1', {
        userId: 'u-stu-2',
        role: Role.STUDENT,
        schoolId: 'school-A',
      }),
    ).rejects.toThrow(ForbiddenException);

    // Cross-school admin denied
    await expect(
      studentsService.findOne('stu-1', {
        userId: 'u-admin-b',
        role: Role.SCHOOL_ADMIN,
        schoolId: 'school-B',
      }),
    ).rejects.toThrow(ForbiddenException);

    // Teacher querying class from another school denied
    await expect(
      studentsService.findByClass('cls-other', {
        userId: 'u-teacher-a',
        role: Role.TEACHER,
        schoolId: 'school-A',
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('ParentsService stores Aadhar & Bank details AES-256 encrypted at rest and enforces RBAC on retrieval', async () => {
    let persistedSerialized = '';
    const prismaMock = {
      parent: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'parent-1',
          userId: 'u-parent-1',
          schoolId: 'school-1',
        }),
      },
      systemLog: {
        findFirst: jest.fn().mockImplementation(async () =>
          persistedSerialized
            ? { message: persistedSerialized, createdAt: new Date() }
            : null,
        ),
        create: jest.fn().mockImplementation(async ({ data }: any) => {
          persistedSerialized = data.message;
          return { id: 'kyc-1', ...data };
        }),
        update: jest.fn().mockImplementation(async ({ data }: any) => {
          persistedSerialized = data.message;
          return { id: 'kyc-1', ...data };
        }),
      },
    } as any;

    const parentsService = new ParentsService(prismaMock);

    await parentsService.saveEncryptedSensitiveDetails('parent-1', {
      aadharNumber: '456789012345',
      bankAccountNumber: '12345678901234',
      bankIfsc: 'SBIN0001234',
      bankAccountHolder: 'Rajesh Sharma',
    });

    const rawStored = JSON.parse(persistedSerialized);
    expect(isEncryptedValue(rawStored.aadharNumber)).toBe(true);
    expect(isEncryptedValue(rawStored.bankAccountNumber)).toBe(true);
    expect(persistedSerialized).not.toContain('456789012345');
    expect(persistedSerialized).not.toContain('12345678901234');

    // Masked response for owning parent
    const masked = await parentsService.getSensitiveDetails('parent-1', {
      userId: 'u-parent-1',
      role: Role.PARENT,
      schoolId: 'school-1',
    });
    expect(masked.aadharMasked).toBe('XXXXXXXX2345');
    expect(masked.bankAccountMasked).toBe('XXXXXXXXXX1234');
    expect(masked.bankAccountHolder).toBe('Rajesh Sharma');

    // Cross-parent denied
    await expect(
      parentsService.getSensitiveDetails('parent-1', {
        userId: 'u-parent-2',
        role: Role.PARENT,
        schoolId: 'school-1',
      }),
    ).rejects.toThrow(ForbiddenException);
  });
});
