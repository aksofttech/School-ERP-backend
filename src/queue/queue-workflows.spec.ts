import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FeeStatus, Role } from '@prisma/client';
import * as fs from 'fs';
import { dirname } from 'path';
import { parseRedisUrl, resolveRedisOptions } from '../common/cache/redis-config';
import { DEFAULT_JOB_OPTIONS, JOB_NAMES, QUEUE_NAMES } from './queue.constants';
import { QueueService } from './queue.service';
import { BulkImportService, IMPORT_BATCH_SIZE } from '../bulk-import/bulk-import.service';
import { PdfService } from '../pdf/pdf.service';
import { EmailDispatchService } from '../email-dispatch/email-dispatch.service';
import { ScheduledTasksService } from '../scheduled-tasks/scheduled-tasks.service';

describe('Background Queue Architecture (Bulk Import, PDF, Email Dispatch, Cron)', () => {
  it('parses rediss:// TLS URLs cleanly with TLS servername for Upstash and Bull', () => {
    const parsed = parseRedisUrl(
      'rediss://default:test-token@example-node.upstash.io:6379',
    );
    expect(parsed).toEqual({
      host: 'example-node.upstash.io',
      port: 6379,
      username: 'default',
      password: 'test-token',
      db: 0,
      tls: { servername: 'example-node.upstash.io' },
    });

    const configMock = {
      get: jest.fn((key: string) =>
        key === 'REDIS_URL'
          ? 'rediss://default:test-token@example-node.upstash.io:6379'
          : undefined,
      ),
    } as unknown as ConfigService;

    const resolved = resolveRedisOptions(configMock);
    expect(resolved.host).toBe('example-node.upstash.io');
    expect(resolved.tls).toEqual({ servername: 'example-node.upstash.io' });
  });

  it('enforces Redis queue cleanup options (removeOnComplete & removeOnFail)', () => {
    expect(DEFAULT_JOB_OPTIONS.removeOnComplete).toEqual({
      age: 3600,
      count: 50,
    });
    expect(DEFAULT_JOB_OPTIONS.removeOnFail).toEqual({
      age: 86400,
      count: 100,
    });
  });

  it('queues jobs asynchronously via in-process fallback when Redis is offline and enforces school isolation', async () => {
    const queueService = new QueueService();
    queueService.registerHandler(
      QUEUE_NAMES.BULK_IMPORT,
      JOB_NAMES.IMPORT_STUDENTS,
      async (ctx) => {
        await ctx.updateProgress({
          percentage: 50,
          processedRows: 100,
          totalRows: 200,
          stage: 'Batch 1/2',
        });
        return { importedCount: 200, skippedCount: 0 };
      },
    );

    const queued = await queueService.enqueue(
      QUEUE_NAMES.BULK_IMPORT,
      JOB_NAMES.IMPORT_STUDENTS,
      { schoolId: 'school-A', requestedByUserId: 'admin-A' },
    );
    expect(queued.jobId).toMatch(/^local-/);
    expect(queued.mode).toBe('in-process');

    // Tenant B must NOT read School A's job
    await expect(
      queueService.getJobStatus(QUEUE_NAMES.BULK_IMPORT, queued.jobId, {
        userId: 'admin-B',
        role: Role.SCHOOL_ADMIN,
        schoolId: 'school-B',
      }),
    ).rejects.toThrow(ForbiddenException);

    // Wait for async local job execution
    await new Promise((r) => setTimeout(r, 80));
    const status = await queueService.getJobStatus(
      QUEUE_NAMES.BULK_IMPORT,
      queued.jobId,
      {
        userId: 'admin-A',
        role: Role.SCHOOL_ADMIN,
        schoolId: 'school-A',
      },
    );
    expect(status.status).toBe('completed');
    expect(status.progress).toBe(100);
    expect(status.result.importedCount).toBe(200);
    await queueService.onModuleDestroy();
  });

  it('stores uploaded spreadsheet on disk (not buffer in Redis) and processes rows in batches of 100', async () => {
    const csvLines = [
      'firstName,lastName,email,rollNumber,dob,className,sectionName',
    ];
    for (let i = 1; i <= 250; i += 1) {
      csvLines.push(
        `Student${i},Test,batch${i}@school.edu,R${i},2013-05-10,Class 10th,A`,
      );
    }
    const buffer = Buffer.from(csvLines.join('\n'), 'utf8');

    let txCount = 0;
    let createdUsers = 0;
    const prismaMock: any = {
      user: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      class: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'class-10',
            name: 'Class 10th',
            sections: [{ id: 'sec-a', name: 'A', classId: 'class-10' }],
          },
        ]),
      },
      student: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn().mockImplementation(async (cb) => {
        txCount += 1;
        return cb({
          user: {
            create: jest.fn().mockImplementation(async ({ data }) => {
              createdUsers += 1;
              return { id: `u-${createdUsers}`, ...data };
            }),
          },
          student: {
            create: jest.fn().mockResolvedValue({ id: `s-${createdUsers}` }),
          },
          teacher: {
            create: jest.fn(),
          },
        });
      }),
    };

    const cacheMock: any = { delByPrefix: jest.fn().mockResolvedValue(undefined) };
    const queueService = new QueueService();
    const notificationsMock: any = {
      create: jest.fn().mockResolvedValue({ id: 'notif-1' }),
    };

    const bulkService = new BulkImportService(
      prismaMock,
      cacheMock,
      queueService,
      notificationsMock,
    );

    const enqueueSpy = jest.spyOn(queueService, 'enqueue');
    queueService.registerHandler(
      QUEUE_NAMES.BULK_IMPORT,
      JOB_NAMES.IMPORT_STUDENTS,
      async (ctx) =>
        bulkService.processQueuedImport(ctx.data, (p) => ctx.updateProgress(p)),
    );

    const queued = await bulkService.enqueueUploadImport(
      'students',
      {
        originalname: '250-students.csv',
        size: buffer.length,
        buffer,
      },
      { userId: 'admin-1', role: Role.SCHOOL_ADMIN, schoolId: 'school-1' },
    );

    const queuedPayload = enqueueSpy.mock.calls[0][2] as any;
    expect(queuedPayload.filePath).toBeTruthy();
    expect(queuedPayload.buffer).toBeUndefined();

    // Poll until complete
    let finalStatus: any;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await new Promise((r) => setTimeout(r, 40));
      finalStatus = await queueService.getJobStatus(
        QUEUE_NAMES.BULK_IMPORT,
        queued.jobId,
        { userId: 'admin-1', role: Role.SCHOOL_ADMIN, schoolId: 'school-1' },
      );
      if (finalStatus.status === 'completed' || finalStatus.status === 'failed') {
        break;
      }
    }

    expect(finalStatus.status).toBe('completed');
    expect(finalStatus.result.importedCount).toBe(250);
    expect(IMPORT_BATCH_SIZE).toBe(100);
    expect(txCount).toBe(3); // 100 + 100 + 50 batches
    expect(fs.existsSync(queuedPayload.filePath)).toBe(false); // Temp file cleaned up
    expect(notificationsMock.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'admin-1',
        title: 'Bulk Import Complete (students)',
      }),
    );

    await queueService.onModuleDestroy();
  });

  it('generates real PDF files on disk and notifies user with download link', async () => {
    const prismaMock: any = {
      student: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'stu-pdf-1',
          schoolId: 'school-pdf-test',
          rollNumber: '101',
          dob: new Date('2012-01-15'),
          user: { firstName: 'Rohan', lastName: 'Sharma', email: 'rohan@school.edu' },
          class: { name: 'Class 10th' },
          section: { name: 'A' },
          school: { name: 'Vidya Mandir', address: 'Jaipur', code: 'VM01', phone: '9999999999' },
          exams: [
            {
              marks: 91,
              exam: { name: 'Half Yearly Math', type: 'MIDTERM', totalMarks: 100 },
            },
          ],
          parents: [],
        }),
      },
    };
    const notificationsMock: any = {
      create: jest.fn().mockResolvedValue({ id: 'notif-pdf' }),
    };

    const pdfService = new PdfService(prismaMock, undefined, notificationsMock);
    const progressUpdates: number[] = [];
    const result = await pdfService.processPdfJob(
      {
        type: 'report-card',
        targetId: 'stu-pdf-1',
        schoolId: 'school-pdf-test',
        requestedByUserId: 'admin-1',
      },
      async (p) => {
        progressUpdates.push(p.percentage);
      },
    );

    expect(result.downloadUrl).toMatch(/^\/pdf\/download\/report-card-stu-pdf-1-.*\.pdf$/);
    expect(result.sizeBytes).toBeGreaterThan(200);
    expect(progressUpdates[progressUpdates.length - 1]).toBe(100);

    const savedPath = await pdfService.resolveDownloadFilePath(
      result.fileName,
      'school-pdf-test',
      Role.SCHOOL_ADMIN,
    );
    const header = fs.readFileSync(savedPath).subarray(0, 5).toString('utf8');
    expect(header).toBe('%PDF-');
    expect(notificationsMock.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'admin-1',
        message: expect.stringContaining(result.downloadUrl),
      }),
    );

    fs.unlinkSync(savedPath);
    fs.rmSync(dirname(savedPath), { recursive: true, force: true });
  });

  it('dispatches bulk email notifications with delay throttling between sends', async () => {
    const notificationsMock: any = {
      create: jest.fn().mockResolvedValue({ id: 'n-email' }),
    };
    const emailService = new EmailDispatchService(
      {} as any,
      undefined,
      notificationsMock,
    );

    const start = Date.now();
    const res = await emailService.processEmailDispatchJob(
      {
        schoolId: 'school-1',
        requestedByUserId: 'admin-1',
        subject: 'Fee Pending Reminder',
        delayMs: 30,
        recipients: [
          { userId: 'p-1', email: 'p1@school.edu', subject: 'Fee', text: 'Due 1' },
          { userId: 'p-2', email: 'p2@school.edu', subject: 'Fee', text: 'Due 2' },
          { userId: 'p-3', email: 'p3@school.edu', subject: 'Fee', text: 'Due 3' },
        ],
      },
      async () => undefined,
    );
    const elapsed = Date.now() - start;

    expect(res.sentCount).toBe(3);
    expect(res.failedCount).toBe(0);
    expect(elapsed).toBeGreaterThanOrEqual(45); // At least two 30ms inter-email delays
    expect(notificationsMock.create).toHaveBeenCalledTimes(4); // 3 recipients + 1 admin summary
  });

  it('computes midnight attendance summary and creates monthly fee invoices idempotently', async () => {
    const prismaMock: any = {
      school: {
        findMany: jest.fn().mockResolvedValue([{ id: 'school-1', name: 'Vidya Mandir' }]),
      },
      attendance: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([{ status: 'PRESENT' }, { status: 'ABSENT' }])
          .mockResolvedValueOnce([
            { status: 'PRESENT' },
            { status: 'PRESENT' },
            { status: 'ABSENT' },
          ]),
      },
      systemLog: {
        create: jest.fn().mockResolvedValue({ id: 'log-cron' }),
      },
      student: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'stu-1', schoolId: 'school-1', fees: [{ amount: 3500 }] },
          { id: 'stu-2', schoolId: 'school-1', fees: [] },
        ]),
      },
      fee: {
        // stu-1 already billed this month; stu-2 should get invoice
        findMany: jest.fn().mockResolvedValue([{ studentId: 'stu-1' }]),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      user: {
        findMany: jest.fn().mockResolvedValue([{ id: 'admin-1', schoolId: 'school-1' }]),
      },
    };
    const cacheMock: any = {
      set: jest.fn().mockResolvedValue(undefined),
      delByPrefix: jest.fn().mockResolvedValue(undefined),
    };
    const notificationsMock: any = {
      create: jest.fn().mockResolvedValue({ id: 'n-cron' }),
    };

    const cronService = new ScheduledTasksService(
      prismaMock,
      cacheMock,
      undefined,
      notificationsMock,
    );

    const attendanceSummary = await cronService.runMidnightAttendanceSummary(
      new Date('2026-12-03T00:00:00Z'),
    );
    expect(attendanceSummary.schoolsProcessed).toBe(1);
    expect(attendanceSummary.summaries[0].monthlyAttendanceRate).toBe('66.67%');
    expect(cacheMock.set).toHaveBeenCalled();
    expect(prismaMock.systemLog.create).toHaveBeenCalled();

    const invoiceResult = await cronService.runMonthlyFeeInvoiceGeneration(
      new Date('2026-12-01T00:00:00Z'),
    );
    expect(invoiceResult.invoicesCreated).toBe(1);
    expect(invoiceResult.skippedExisting).toBe(1);
    expect(prismaMock.fee.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          studentId: 'stu-2',
          status: FeeStatus.PENDING,
        }),
      ],
    });
  });
});
