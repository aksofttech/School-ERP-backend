import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FeeStatus, Role } from '@prisma/client';
import * as fs from 'fs';
import { join } from 'path';
import sharp from 'sharp';
import {
  processIdCardPortraitPhoto,
} from '../common/utils/image-processor';
import { JOB_NAMES, QUEUE_NAMES } from '../queue/queue.constants';
import {
  CR80_HEIGHT_PT,
  CR80_WIDTH_PT,
  renderAdmitCardsPdfBuffer,
  renderCr80IdCardsPdfBuffer,
} from './exam-docs-pdf.renderer';
import { ExamFormsService } from './exam-forms.service';

describe('Exam Forms Workflow, Admit Card QR + Room Logic, and CR80 ID Cards', () => {
  const cleanupPaths: string[] = [];

  afterEach(async () => {
    for (const target of cleanupPaths.splice(0, cleanupPaths.length)) {
      await fs.promises.rm(target, { recursive: true, force: true }).catch(() => undefined);
    }
    jest.restoreAllMocks();
  });

  function createInMemoryService() {
    const storedLogs: Array<{ id: string; level: string; message: string; createdAt: Date }> = [];
    const fees = new Map<string, any>();

    const studentA = {
      id: 'stu-1',
      userId: 'u-stu-1',
      rollNumber: '101',
      classId: 'cls-10',
      schoolId: 'sch-exam-spec',
      user: { id: 'u-stu-1', firstName: 'Aarav', lastName: 'Sharma', phone: '9876543210', email: 'aarav@test.in' },
      class: { id: 'cls-10', name: 'Class 10' },
      section: { id: 'sec-a', name: 'A' },
      school: { id: 'sch-exam-spec', name: 'Vikas Public School', code: 'VPS01', address: 'Jaipur, RJ', phone: '0141-222333' },
      parents: [{ userId: 'u-par-1', fatherName: 'Rajesh Sharma', user: { id: 'u-par-1', firstName: 'Rajesh', lastName: 'Sharma', phone: '9876543210' } }],
    };

    const studentB = {
      ...studentA,
      id: 'stu-2',
      userId: 'u-stu-2',
      rollNumber: '102',
      user: { id: 'u-stu-2', firstName: 'Diya', lastName: 'Verma', phone: '9988776655', email: 'diya@test.in' },
      parents: [{ userId: 'u-par-2', fatherName: 'Suresh Verma', user: { id: 'u-par-2', firstName: 'Suresh', lastName: 'Verma', phone: '9988776655' } }],
    };

    const studentsById: Record<string, any> = {
      'stu-1': studentA,
      'stu-2': studentB,
    };

    const exam = {
      id: 'ex-final',
      name: 'Annual Final Exam 2026',
      type: 'FINAL',
      date: new Date(Date.UTC(2026, 11, 20)),
      totalMarks: 100,
      passingMarks: 33,
      classId: 'cls-10',
      class: { id: 'cls-10', name: 'Class 10', schoolId: 'sch-exam-spec' },
    };

    const mockTx = {
      systemLog: {
        deleteMany: jest.fn().mockImplementation(({ where }) => {
          const prefix = where?.message?.startsWith;
          for (let i = storedLogs.length - 1; i >= 0; i -= 1) {
            if (storedLogs[i].level === where.level && (!prefix || storedLogs[i].message.startsWith(prefix))) {
              storedLogs.splice(i, 1);
            }
          }
          return Promise.resolve({ count: 1 });
        }),
        create: jest.fn().mockImplementation(({ data }) => {
          const row = {
            id: `log-${storedLogs.length + 1}`,
            level: data.level,
            message: data.message,
            createdAt: new Date(),
          };
          storedLogs.unshift(row);
          return Promise.resolve(row);
        }),
      },
    };

    const mockPrisma = {
      student: {
        findUnique: jest.fn().mockImplementation(({ where }) => Promise.resolve(studentsById[where.id] || null)),
        findMany: jest.fn().mockResolvedValue([studentA, studentB]),
        count: jest.fn().mockResolvedValue(2),
      },
      exam: {
        findUnique: jest.fn().mockImplementation(({ where }) => Promise.resolve(where.id === 'ex-final' ? exam : null)),
        findMany: jest.fn().mockResolvedValue([exam]),
        findFirst: jest.fn().mockResolvedValue(exam),
      },
      class: {
        findUnique: jest.fn().mockResolvedValue({ id: 'cls-10', name: 'Class 10', schoolId: 'sch-exam-spec' }),
      },
      fee: {
        create: jest.fn().mockImplementation(({ data }) => {
          const rec = { id: `fee-${fees.size + 1}`, ...data };
          fees.set(rec.id, rec);
          return Promise.resolve(rec);
        }),
        update: jest.fn().mockImplementation(({ where, data }) => {
          const existing = fees.get(where.id) || { id: where.id };
          const updated = { ...existing, ...data };
          fees.set(where.id, updated);
          return Promise.resolve(updated);
        }),
      },
      systemLog: {
        findMany: jest.fn().mockImplementation(({ where }) =>
          Promise.resolve(
            storedLogs.filter((l) => {
              if (where?.level && l.level !== where.level) return false;
              const prefix = where?.message?.startsWith;
              if (prefix && !l.message.startsWith(prefix)) return false;
              return true;
            }),
          ),
        ),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(mockTx)),
    };

    const mockQueue = {
      enqueue: jest.fn().mockResolvedValue({
        jobId: 'job-cr80-1',
        queue: QUEUE_NAMES.PDF_GENERATION,
        name: JOB_NAMES.GENERATE_CLASS_ID_CARDS,
        status: 'waiting',
        mode: 'in-process',
      }),
    };

    const mockNotifications = {
      create: jest.fn().mockResolvedValue({ id: 'notif-1' }),
    };

    const mockConfig = new ConfigService({
      JWT_SECRET: 'test-exam-secret',
      FRONTEND_URL: 'http://localhost:3001',
    });

    const service = new ExamFormsService(
      mockPrisma as any,
      mockConfig,
      mockQueue as any,
      mockNotifications as any,
    );

    cleanupPaths.push(join(process.cwd(), 'uploads', 'secure', 'sch-exam-spec'));
    cleanupPaths.push(join(process.cwd(), 'uploads', 'photos', 'sch-exam-spec'));

    return { service, fees, mockQueue, mockNotifications };
  }

  it('crops landscape uploaded photo to exact 300x360 (1:1.2) portrait via sharp and renders exact CR80 (85.60 x 53.98 mm) ID Card PDF', async () => {
    const landscapePng = await sharp({
      create: {
        width: 800,
        height: 400,
        channels: 3,
        background: { r: 45, g: 120, b: 220 },
      },
    })
      .png()
      .toBuffer();

    const processed = await processIdCardPortraitPhoto(
      landscapePng,
      'sch-exam-spec',
      'stu-crop-test',
    );
    cleanupPaths.push(join(process.cwd(), 'uploads', 'photos', 'sch-exam-spec'));

    const meta = await sharp(processed.pngBuffer).metadata();
    expect(meta.width).toBe(300);
    expect(meta.height).toBe(360);
    expect(fs.existsSync(processed.pngPath)).toBe(true);

    const pdfBuffer = await renderCr80IdCardsPdfBuffer([
      {
        studentId: 'stu-crop-test',
        studentName: 'Aarav Sharma',
        rollNumber: '101',
        className: 'Class 10 - A',
        bloodGroup: 'O+',
        parentName: 'Rajesh Sharma',
        contactPhone: '9876543210',
        schoolName: 'Vikas Public School',
        schoolCode: 'VPS01',
        photoPath: processed.pngPath,
      },
    ]);

    const pdfStr = pdfBuffer.toString('latin1');
    expect(pdfStr.startsWith('%PDF-')).toBe(true);
    // Verify MediaBox dimensions match CR80 85.60mm x 53.98mm in points
    expect(pdfStr).toContain(`/MediaBox [0 0 ${CR80_WIDTH_PT} ${CR80_HEIGHT_PT}]`);
  });

  it('enforces payment gating, room capacity validation, auto-unlocks Admit Card + QR verification, and catches fake tokens', async () => {
    const { service, fees, mockNotifications } = createInMemoryService();
    const parent1 = { userId: 'u-par-1', role: Role.PARENT, schoolId: 'sch-exam-spec' };
    const parent2 = { userId: 'u-par-2', role: Role.PARENT, schoolId: 'sch-exam-spec' };
    const admin = { userId: 'u-adm-1', role: Role.SCHOOL_ADMIN, schoolId: 'sch-exam-spec' };

    // Configure a strict capacity-1 room
    await service.saveRoom({ name: 'VIP Hall', capacity: 1 }, admin);

    const form1 = await service.submitExamForm(
      {
        studentId: 'stu-1',
        examId: 'ex-final',
        subjects: ['Mathematics', 'Science'],
        bloodGroup: 'B+',
        examFeeAmount: 500,
      },
      parent1,
    );
    expect(form1.status).toBe('PENDING_PAYMENT');

    // Admin CANNOT approve before payment clears
    await expect(
      service.approveExamForm(
        form1.id,
        { roomNumber: 'VIP Hall', autoAssignRoom: false },
        admin,
      ),
    ).rejects.toThrow(BadRequestException);

    // Parent pays fee via checkout -> PENDING_APPROVAL
    const paidForm1 = await service.payExamForm(form1.id, { paymentMethod: 'Razorpay Test' }, parent1);
    expect(paidForm1.status).toBe('PENDING_APPROVAL');
    expect(fees.get(form1.feeId!)?.status).toBe(FeeStatus.PAID);

    // Admin approves & assigns VIP Hall -> auto-generates Admit Card + Notification
    const approved1 = await service.approveExamForm(
      form1.id,
      { roomNumber: 'VIP Hall', autoAssignRoom: false },
      admin,
    );
    expect(approved1.status).toBe('APPROVED');
    expect(approved1.roomNumber).toBe('VIP Hall');
    expect(approved1.seatNumber).toBe('VIPHAL-01');
    expect(approved1.admitToken).toBeTruthy();
    expect(mockNotifications.create).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(`/exam-forms/${form1.id}/admit-card`),
      }),
    );

    // Second student tries to squeeze into full VIP Hall (capacity 1) -> BLOCKED!
    const form2 = await service.submitExamForm(
      {
        studentId: 'stu-2',
        examId: 'ex-final',
        subjects: ['Mathematics'],
        examFeeAmount: 500,
      },
      parent2,
    );
    await service.payExamForm(form2.id, { paymentMethod: 'UPI' }, parent2);

    await expect(
      service.approveExamForm(
        form2.id,
        { roomNumber: 'VIP Hall', autoAssignRoom: false },
        admin,
      ),
    ).rejects.toThrow(/full/i);

    // Dynamic QR verification succeeds for authentic token and rejects tampered token
    const verified = await service.verifyAdmitCardToken(approved1.admitToken!);
    expect(verified.valid).toBe(true);
    expect(verified.student?.rollNumber).toBe('101');
    expect(verified.exam?.roomNumber).toBe('VIP Hall');

    const tampered = await service.verifyAdmitCardToken(`${approved1.admitToken}tamper`);
    expect(tampered.valid).toBe(false);
    expect(tampered.reason).toMatch(/Invalid or tampered/i);

    // Single Admit Card PDF renders cleanly with QR
    const singleAdmit = await service.generateSingleAdmitCardPdf(form1.id, parent1);
    expect(singleAdmit.buffer.slice(0, 5).toString('utf8')).toBe('%PDF-');
  });

  it('queues bulk class CR80 ID cards onto BullMQ worker and writes multi-page PVC PDF + Notification', async () => {
    const { service, mockQueue, mockNotifications } = createInMemoryService();
    const admin = { userId: 'u-adm-1', role: Role.SCHOOL_ADMIN, schoolId: 'sch-exam-spec' };

    const queued = await service.enqueueBulkClassDocs('bulk-id-cards', 'cls-10', {}, admin);
    expect(queued.async).toBe(true);
    expect(mockQueue.enqueue).toHaveBeenCalledWith(
      QUEUE_NAMES.PDF_GENERATION,
      JOB_NAMES.GENERATE_CLASS_ID_CARDS,
      expect.objectContaining({ classId: 'cls-10', type: 'bulk-id-cards' }),
    );

    const jobResult = await service.processBulkJob(
      {
        type: 'bulk-id-cards',
        classId: 'cls-10',
        schoolId: 'sch-exam-spec',
        requestedByUserId: 'u-adm-1',
      },
      async () => undefined,
    );

    const outPath = join(process.cwd(), 'uploads', 'secure', 'sch-exam-spec', jobResult.fileName);
    expect(fs.existsSync(outPath)).toBe(true);
    expect(jobResult.downloadUrl).toBe(`/exam-forms/secure-download/${jobResult.fileName}`);
    expect(mockNotifications.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u-adm-1',
        message: expect.stringContaining(jobResult.downloadUrl),
      }),
    );

    // A4 Admit card renderer smoke check
    const a4Buf = await renderAdmitCardsPdfBuffer([
      {
        formId: 'frm-1',
        studentId: 'stu-1',
        studentName: 'Aarav Sharma',
        rollNumber: '101',
        className: 'Class 10',
        schoolName: 'VPS',
        schoolCode: 'VPS01',
        examName: 'Finals',
        examDateLabel: '20 Dec 2026',
        timeSlot: '09:30 AM - 12:30 PM',
        roomNumber: 'Room 101',
        seatNumber: 'RM101-01',
        subjects: [{ subject: 'Maths', date: '20 Dec 2026', timeSlot: '09:30 AM', roomNumber: 'Room 101' }],
        verifyUrl: 'http://localhost:3001/verify/admit-card?token=abc',
      },
    ]);
    expect(a4Buf.slice(0, 5).toString('utf8')).toBe('%PDF-');
  });
});
