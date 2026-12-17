import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Role } from '@prisma/client';
import * as fs from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ExcelJS = require('exceljs');
import { AttendanceService } from '../attendance/attendance.service';
import { TeacherAttendanceStatus } from '../attendance/dto/mark-attendance.dto';
import { UsersService } from '../users/users.service';
import { JOB_NAMES, QUEUE_NAMES } from '../queue/queue.constants';
import { ExportService } from './export.service';
import {
  applyDatasetControls,
  assertMaxDateRange,
  renderExcelBuffer,
  renderHtmlPdfToFile,
  renderPdfBuffer,
  streamExcelToFile,
} from './export.renderer';
import { ExportDataset, SYNC_ROW_THRESHOLD } from './export.types';

describe('Universal Export System & Teacher Attendance', () => {
  const tempFiles: string[] = [];

  afterEach(async () => {
    for (const file of tempFiles.splice(0, tempFiles.length)) {
      await fs.promises.rm(file, { recursive: true, force: true }).catch(() => undefined);
    }
    jest.restoreAllMocks();
  });

  it('writes genuine JS Date cells with dd-mm-yyyy numFmt in ExcelJS sync exports', async () => {
    const sampleDate = new Date(Date.UTC(2026, 11, 3));
    const dataset: ExportDataset = {
      title: 'Attendance Register',
      sheetName: 'Attendance',
      fileNameBase: 'attendance-test',
      columns: [
        { header: 'Date', key: 'date', width: 15, type: 'date', numFmt: 'dd-mm-yyyy' },
        { header: 'Student', key: 'name', width: 22 },
        { header: 'Amount', key: 'fee', width: 14, type: 'currency' },
      ],
      rows: [
        { date: sampleDate, name: 'Aarav Sharma', fee: 12500 },
      ],
    };

    const buffer = await renderExcelBuffer(dataset);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    const sheet = wb.getWorksheet('Attendance');

    // Row 1 = title, Row 2 = subtitle, Row 3 = header, Row 4 = data row 1
    const dateCell = sheet.getRow(4).getCell(1);
    const feeCell = sheet.getRow(4).getCell(3);

    expect(dateCell.value instanceof Date).toBe(true);
    expect((dateCell.value as Date).toISOString().slice(0, 10)).toBe('2026-12-03');
    expect(dateCell.numFmt).toBe('dd-mm-yyyy');
    expect(feeCell.value).toBe(12500);
    expect(feeCell.numFmt).toBe('#,##0.00');
  });

  it('generates valid PDF buffers cleanly via PDFKit for tabular reports', async () => {
    const dataset: ExportDataset = {
      title: 'Fee Defaulters',
      fileNameBase: 'fee-defaulters',
      columns: [
        { header: 'Roll', key: 'roll', width: 10 },
        { header: 'Name', key: 'name', width: 20 },
        { header: 'Due', key: 'due', width: 15, type: 'currency' },
      ],
      rows: [{ roll: '101', name: 'Diya Verma', due: 8500 }],
    };

    const pdfBuf = await renderPdfBuffer(dataset);
    expect(pdfBuf.slice(0, 5).toString('utf8')).toBe('%PDF-');
    expect(pdfBuf.length).toBeGreaterThan(400);
  });

  it('streams large Excel exports (>= 500 rows) to disk with constant-memory WorkbookWriter', async () => {
    const outPath = join(tmpdir(), `erp-stream-${Date.now()}.xlsx`);
    tempFiles.push(outPath);

    const rows = Array.from({ length: 550 }, (_, idx) => ({
      date: new Date(Date.UTC(2026, 0, (idx % 28) + 1)),
      name: `Student ${idx + 1}`,
    }));
    const progressCalls: number[] = [];

    await streamExcelToFile(
      {
        title: 'Large Directory',
        sheetName: 'Directory',
        fileNameBase: 'large-dir',
        columns: [
          { header: 'Date', key: 'date', width: 14, type: 'date' },
          { header: 'Name', key: 'name', width: 20 },
        ],
        rows,
      },
      outPath,
      async (snap) => {
        progressCalls.push(snap.percentage);
      },
    );

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(outPath);
    const ws = wb.getWorksheet('Directory');
    expect(ws.actualRowCount).toBe(551); // 1 header + 550 streamed rows
    expect(progressCalls[progressCalls.length - 1]).toBe(95);
  });

  it('enforces max 6-month (185-day) range guard and chronological ordering', () => {
    expect(() => assertMaxDateRange('2026-01-01', '2026-08-01')).toThrow(
      BadRequestException,
    );
    expect(() => assertMaxDateRange('2026-06-01', '2026-01-01')).toThrow(
      BadRequestException,
    );
    const valid = assertMaxDateRange('2026-01-01', '2026-06-01');
    expect(valid.start).toBeInstanceOf(Date);
    expect(valid.end).toBeInstanceOf(Date);
  });

  it('closes Puppeteer Page and Browser in finally and falls back to PDFKit on launch/render failure', async () => {
    const outPath = join(tmpdir(), `erp-puppeteer-${Date.now()}.pdf`);
    tempFiles.push(outPath);

    const pageClose = jest.fn().mockResolvedValue(undefined);
    const browserClose = jest.fn().mockResolvedValue(undefined);
    const launchMock = jest.fn().mockResolvedValue({
      newPage: jest.fn().mockResolvedValue({
        setContent: jest.fn().mockRejectedValue(new Error('Simulated page crash')),
        pdf: jest.fn(),
        close: pageClose,
      }),
      close: browserClose,
    });

    jest.doMock('puppeteer', () => ({ launch: launchMock }), { virtual: true });

    let mode: 'puppeteer' | 'pdfkit-fallback' = 'puppeteer';
    try {
      mode = await renderHtmlPdfToFile(
        '<html><body><h1>Report Card</h1></body></html>',
        outPath,
        {
          title: 'Fallback Report Card',
          fileNameBase: 'fallback-rc',
          columns: [{ header: 'Subject', key: 'subject', width: 24 }],
          rows: [{ subject: 'Mathematics - 92%' }],
        },
      );
    } finally {
      jest.dontMock('puppeteer');
    }

    expect(mode).toBe('pdfkit-fallback');
    expect(launchMock).toHaveBeenCalledTimes(1);
    expect(pageClose).toHaveBeenCalledTimes(1);
    expect(browserClose).toHaveBeenCalledTimes(1);
    const written = await fs.promises.readFile(outPath);
    expect(written.slice(0, 5).toString('utf8')).toBe('%PDF-');
  });

  it('routes < 500 rows to Sync binary stream and >= 500 rows / bulk HTML to Async queue + Notification', async () => {
    const smallDataset: ExportDataset = {
      title: 'Teachers List',
      fileNameBase: 'teachers',
      columns: [{ header: 'Name', key: 'name', width: 20 }],
      rows: [{ name: 'Kavita Joshi' }],
    };
    const bigDataset: ExportDataset = {
      title: 'Bulk Students',
      fileNameBase: 'students-big',
      columns: [{ header: 'Name', key: 'name', width: 20 }],
      rows: Array.from({ length: SYNC_ROW_THRESHOLD }, (_, i) => ({
        name: `Student ${i + 1}`,
      })),
    };

    const mockExportData = {
      resolveSchoolId: jest.fn().mockResolvedValue('school-1'),
      buildDataset: jest.fn().mockResolvedValue(smallDataset),
    };
    const mockQueue = {
      enqueue: jest.fn().mockResolvedValue({
        jobId: 'job-exp-1',
        queue: QUEUE_NAMES.EXPORT_GENERATION,
        name: JOB_NAMES.RUN_EXPORT,
        status: 'waiting',
        mode: 'in-process',
      }),
    };
    const mockNotifications = {
      create: jest.fn().mockResolvedValue({ id: 'notif-1' }),
    };

    const svc = new ExportService(
      mockExportData as any,
      mockQueue as any,
      mockNotifications as any,
    );

    const requester = {
      userId: 'admin-1',
      role: Role.SCHOOL_ADMIN,
      schoolId: 'school-1',
    };

    // Sync path (< 500 rows)
    const syncRes = await svc.handleExportRequest(
      'teachers',
      { format: 'xlsx' },
      requester,
    );
    expect(syncRes.mode).toBe('sync');
    if (syncRes.mode === 'sync') {
      expect(syncRes.buffer.length).toBeGreaterThan(200);
      expect(syncRes.fileName).toBe('teachers.xlsx');
    }
    expect(mockQueue.enqueue).not.toHaveBeenCalled();

    // Async path (>= 500 rows)
    mockExportData.buildDataset.mockResolvedValue(bigDataset);
    const asyncRes = await svc.handleExportRequest(
      'students',
      { format: 'xlsx' },
      requester,
    );
    expect(asyncRes.mode).toBe('async');
    if (asyncRes.mode === 'async') {
      expect(asyncRes.jobId).toBe('job-exp-1');
    }
    expect(mockQueue.enqueue).toHaveBeenCalledWith(
      QUEUE_NAMES.EXPORT_GENERATION,
      JOB_NAMES.RUN_EXPORT,
      expect.objectContaining({
        type: 'students',
        format: 'xlsx',
        schoolId: 'school-1',
      }),
    );

    // Worker completion notifies requester with /export/download link
    const jobRes = await svc.processExportJob(
      {
        type: 'students',
        format: 'xlsx',
        query: {},
        schoolId: 'school-1',
        requestedByUserId: 'admin-1',
        requestedByRole: Role.SCHOOL_ADMIN,
      },
      async () => undefined,
    );

    const generatedDiskFile = join(
      process.cwd(),
      'uploads',
      'exports',
      'school-1',
      jobRes.fileName,
    );
    tempFiles.push(join(process.cwd(), 'uploads', 'exports', 'school-1'));

    expect(fs.existsSync(generatedDiskFile)).toBe(true);
    expect(jobRes.downloadUrl).toBe(`/export/download/${jobRes.fileName}`);
    expect(mockNotifications.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'admin-1',
        message: expect.stringContaining(`/export/download/${jobRes.fileName}`),
      }),
    );

    // RBAC check blocks STUDENT from exporting fee-defaulters
    expect(() =>
      svc.assertAllowedForRole('fee-defaulters', Role.STUDENT),
    ).toThrow(ForbiddenException);
  });

  it('persists and aggregates daily & range Teacher Attendance via AttendanceService', async () => {
    const storedLogs: Array<{ id: string; level: string; message: string; createdAt: Date }> = [];
    const mockTx = {
      systemLog: {
        deleteMany: jest.fn().mockImplementation(({ where }) => {
          const prefix = where?.message?.startsWith;
          for (let i = storedLogs.length - 1; i >= 0; i -= 1) {
            if (!prefix || storedLogs[i].message.startsWith(prefix)) {
              storedLogs.splice(i, 1);
            }
          }
          return Promise.resolve({ count: 1 });
        }),
        create: jest.fn().mockImplementation(({ data }) => {
          storedLogs.push({
            id: `log-${storedLogs.length + 1}`,
            level: data.level,
            message: data.message,
            createdAt: new Date(),
          });
          return Promise.resolve(storedLogs[storedLogs.length - 1]);
        }),
      },
    };
    const teachersList = [
      {
        id: 'tch-1',
        qualification: 'M.Sc Maths',
        experience: 8,
        user: { firstName: 'Kavita', lastName: 'Joshi', email: 'kavita@school.test' },
      },
      {
        id: 'tch-2',
        qualification: 'B.Ed Physics',
        experience: 5,
        user: { firstName: 'Dinesh', lastName: 'Pareek', email: 'dinesh@school.test' },
      },
    ];
    const mockPrisma = {
      teacher: {
        findMany: jest.fn().mockResolvedValue(teachersList),
      },
      systemLog: {
        findMany: jest.fn().mockImplementation(() => Promise.resolve([...storedLogs])),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(mockTx)),
    };
    const mockCache = {
      del: jest.fn().mockResolvedValue(undefined),
      delByPrefix: jest.fn().mockResolvedValue(undefined),
    };

    const attService = new AttendanceService(mockPrisma as any, mockCache as any);
    const adminUser = { userId: 'admin-1', role: Role.SCHOOL_ADMIN, schoolId: 'school-1' };

    const saved = await attService.markTeacherAttendance(
      {
        date: '2026-12-03',
        records: [
          { teacherId: 'tch-1', status: TeacherAttendanceStatus.PRESENT },
          { teacherId: 'tch-2', status: TeacherAttendanceStatus.EXCUSED },
        ],
      },
      adminUser,
    );

    expect(saved.date).toBe('2026-12-03');
    expect(saved.summary.present).toBe(1);
    expect(saved.summary.excused).toBe(1);

    const fetched = await attService.getTeacherAttendance(
      { date: '2026-12-03' },
      adminUser,
    );
    expect(fetched.saved).toBe(true);
    expect(fetched.summary.totalTeachers).toBe(2);
    expect(fetched.summary.attendanceRate).toBe(50);
    expect(fetched.records).toHaveLength(2);
  });

  it('sorts and slices export datasets via sortBy, sortOrder, and limit controls (turning >=500 rows into sync when limited)', async () => {
    const unsortedDataset: ExportDataset = {
      title: 'Fee Collection',
      subtitle: 'All Fees',
      fileNameBase: 'fee-collection',
      columns: [
        { header: 'Student', key: 'student', width: 20 },
        { header: 'Amount', key: 'amount', width: 14, type: 'currency' },
      ],
      rows: Array.from({ length: 600 }, (_, i) => ({
        student: `Student ${i + 1}`,
        amount: i === 0 ? 50000 : 1000 + i,
      })),
    };

    const sortedLimited = applyDatasetControls(unsortedDataset, {
      sortBy: 'amount',
      sortOrder: 'desc',
      limit: 3,
    });
    expect(sortedLimited.rows).toHaveLength(3);
    expect(sortedLimited.rows[0].amount).toBe(50000);
    expect(sortedLimited.rows[1].amount).toBe(1599);
    expect(sortedLimited.subtitle).toContain('Sorted by Amount (DESC)');
    expect(sortedLimited.subtitle).toContain('Limit: 3 rows');

    const mockQueue = { enqueue: jest.fn() };
    const svc = new ExportService(
      {
        resolveSchoolId: jest.fn().mockResolvedValue('school-1'),
        buildDataset: jest.fn().mockResolvedValue(unsortedDataset),
      } as any,
      mockQueue as any,
      undefined,
    );

    const syncLimited = await svc.handleExportRequest(
      'fee-collection',
      { format: 'xlsx', sortBy: 'amount', sortOrder: 'desc', limit: 25 },
      { userId: 'admin-1', role: Role.SCHOOL_ADMIN, schoolId: 'school-1' },
    );

    expect(syncLimited.mode).toBe('sync');
    if (syncLimited.mode === 'sync') {
      expect(syncLimited.rowCount).toBe(25);
    }
    expect(mockQueue.enqueue).not.toHaveBeenCalled();
  });

  it('excludes STUDENT and PARENT accounts when UsersService.findAll is called with staffOnly=true', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const count = jest.fn().mockResolvedValue(0);
    const usersSvc = new UsersService({
      user: { findMany, count },
    } as any);

    await usersSvc.findAll(
      { staffOnly: true, page: 1, limit: 10 },
      { userId: 'admin-1', role: Role.SCHOOL_ADMIN, schoolId: 'school-1' },
    );
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          schoolId: 'school-1',
          role: { in: [Role.TEACHER, Role.SCHOOL_ADMIN] },
        }),
      }),
    );

    // Even if a client tries to force role=STUDENT with staffOnly=true, nothing leaks
    await usersSvc.findAll(
      { staffOnly: true, role: Role.STUDENT as any, page: 1, limit: 10 },
      { userId: 'admin-1', role: Role.SCHOOL_ADMIN, schoolId: 'school-1' },
    );
    expect(findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          role: { in: [] },
        }),
      }),
    );
  });
});
