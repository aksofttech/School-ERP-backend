import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AttendanceStatus, DayOfWeek, FeeStatus, Gender, Role } from '@prisma/client';
import { ParentsService } from './parents.service';

describe('ParentsService - All-Over Student Profile', () => {
  const schoolId = 'sch-1';
  const parentUserId = 'u-par-1';
  const otherParentUserId = 'u-par-other';
  const studentId = 'stu-1';

  function createService() {
    const mockStudentRecord = {
      id: studentId,
      rollNumber: 'VM-101',
      gender: Gender.MALE,
      dob: new Date('2010-05-12T00:00:00.000Z'),
      createdAt: new Date('2026-04-01T00:00:00.000Z'),
      classId: 'cls-10',
      sectionId: 'sec-a',
      schoolId,
      user: {
        id: 'u-stu-1',
        email: 'aarav@student.edu.in',
        firstName: 'Aarav',
        lastName: 'Agarwal',
        phone: '9829044001',
        isActive: true,
      },
      class: { id: 'cls-10', name: 'Class 10th' },
      section: { id: 'sec-a', name: 'A' },
      school: {
        id: schoolId,
        name: 'Vidya Mandir',
        code: 'VM01',
        address: 'Jaipur',
        phone: '0141-222333',
        email: 'info@vidyamandir.edu.in',
      },
      parents: [
        {
          id: 'par-1',
          userId: parentUserId,
          fatherName: 'Sanjay Agarwal',
          motherName: 'Sunita Agarwal',
          address: 'Malviya Nagar, Jaipur',
          secondaryPhone: '9829044999',
          user: {
            id: parentUserId,
            firstName: 'Sanjay',
            lastName: 'Agarwal',
            email: 'sanjay.agarwal@gmail.com',
            phone: '9829044001',
          },
        },
      ],
    };

    const mockPrisma = {
      student: {
        findUnique: jest.fn().mockImplementation(({ where }) =>
          Promise.resolve(where.id === studentId ? mockStudentRecord : null),
        ),
      },
      attendance: {
        groupBy: jest.fn().mockResolvedValue([
          { status: AttendanceStatus.PRESENT, _count: { _all: 18 } },
          { status: AttendanceStatus.ABSENT, _count: { _all: 2 } },
        ]),
        findMany: jest.fn().mockResolvedValue([
          { id: 'att-1', date: new Date('2026-12-01'), status: AttendanceStatus.PRESENT },
        ]),
      },
      examResult: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'er-1',
            examId: 'ex-1',
            marks: 88,
            exam: {
              id: 'ex-1',
              name: 'Midterm Math',
              type: 'MIDTERM',
              date: new Date('2026-10-10'),
              totalMarks: 100,
              passingMarks: 35,
            },
          },
        ]),
      },
      fee: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'fee-1',
            amount: 5000,
            status: FeeStatus.PAID,
            dueDate: new Date('2026-07-10'),
            createdAt: new Date('2026-07-01'),
          },
          {
            id: 'fee-2',
            amount: 2500,
            status: FeeStatus.PENDING,
            dueDate: new Date('2099-01-10'),
            createdAt: new Date('2026-12-01'),
          },
        ]),
      },
      document: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'doc-1',
            fileName: 'birth-cert.pdf',
            fileType: 'application/pdf',
            s3Url: '/uploads/birth-cert.pdf',
            fileSize: 20480,
            documentType: 'ID_PROOF',
            description: 'Birth certificate',
            createdAt: new Date('2026-04-02'),
          },
        ]),
      },
      timetable: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'tt-1',
            day: DayOfWeek.MONDAY,
            startTime: '09:00',
            endTime: '09:45',
            room: 'Room 101',
            subject: { id: 'sub-1', name: 'Mathematics', code: 'MATH' },
            teacher: {
              id: 't-1',
              user: { firstName: 'Rajesh', lastName: 'Sharma' },
            },
          },
        ]),
      },
      homework: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'hw-1',
            title: 'Trigonometry Sheet',
            description: 'Ex 8.1',
            dueDate: new Date('2026-12-15'),
            createdAt: new Date('2026-12-10'),
            subject: { id: 'sub-1', name: 'Mathematics' },
            teacher: { user: { firstName: 'Rajesh', lastName: 'Sharma' } },
          },
        ]),
      },
      subject: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'sub-1',
            name: 'Mathematics',
            code: 'MATH',
            teacher: { user: { firstName: 'Rajesh', lastName: 'Sharma' } },
          },
        ]),
      },
      systemLog: {
        findMany: jest.fn().mockImplementation(({ where }) => {
          if (where.level === 'STUDENT_CARD_META') {
            return Promise.resolve([
              {
                message: `[STUDENT_CARD_META|${schoolId}|${studentId}]|${JSON.stringify({
                  studentId,
                  schoolId,
                  bloodGroup: 'B+',
                  emergencyPhone: '9829044999',
                })}`,
              },
            ]);
          }
          if (where.level === 'EXAM_FORM') {
            return Promise.resolve([
              {
                message: `[EXAM_FORM|${schoolId}|form-1]|${JSON.stringify({
                  id: 'form-1',
                  studentId,
                  status: 'APPROVED',
                  subjects: ['Mathematics'],
                  roomNumber: 'Room 101',
                  seatNumber: 'RM101-01',
                  timeSlot: '09:00 AM',
                })}`,
              },
            ]);
          }
          return Promise.resolve([]);
        }),
      },
      vehicle: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'bus-1',
            number: 'RJ-14-PA-2024',
            driver: 'Ramesh Sharma',
            model: 'Starbus',
            phone: '9829112345',
            capacity: 40,
          },
        ]),
      },
    };

    const service = new ParentsService(mockPrisma as any);
    return { service };
  }

  it('returns aggregated complete student profile for a linked parent', async () => {
    const { service } = createService();
    const res = await service.getLinkedStudentFullProfile(studentId, {
      userId: parentUserId,
      role: Role.PARENT,
      schoolId,
    });

    expect(res.student.fullName).toBe('Aarav Agarwal');
    expect(res.student.bloodGroup).toBe('B+');
    expect(res.attendance.summary.attendanceRate).toBe(90);
    expect(res.academics.examAverage).toBe(88);
    expect(res.academics.timetable).toHaveLength(1);
    expect(res.academics.homework).toHaveLength(1);
    expect(res.fees.summary.totalPaid).toBe(5000);
    expect(res.fees.summary.pendingAmount).toBe(2500);
    expect(res.examForms).toHaveLength(1);
    expect(res.documents).toHaveLength(1);
    expect(res.transportFleet).toHaveLength(1);
  });

  it('blocks unlinked parent or non-parent roles and throws NotFound for missing student', async () => {
    const { service } = createService();

    await expect(
      service.getLinkedStudentFullProfile(studentId, {
        userId: otherParentUserId,
        role: Role.PARENT,
        schoolId,
      }),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      service.getLinkedStudentFullProfile(studentId, {
        userId: 't-1',
        role: Role.TEACHER,
        schoolId,
      }),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      service.getLinkedStudentFullProfile('missing-id', {
        userId: parentUserId,
        role: Role.PARENT,
        schoolId,
      }),
    ).rejects.toThrow(NotFoundException);
  });
});
