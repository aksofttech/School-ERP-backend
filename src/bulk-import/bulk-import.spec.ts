import * as zlib from 'zlib';
import { BadRequestException } from '@nestjs/common';
import {
  matrixToParsedRecords,
  parseCsvMatrix,
  parseSpreadsheetUpload,
} from './spreadsheet-parser';
import { BulkImportService } from './bulk-import.service';

/**
 * Helper to create a valid ZIP-compressed .xlsx buffer in memory for tests
 */
function buildMinimalXlsxBuffer(rows: string[][]): Buffer {
  const sheetRowsXml = rows
    .map((cols, rIdx) => {
      const rowNum = rIdx + 1;
      const cellsXml = cols
        .map((val, cIdx) => {
          const colLetter = String.fromCharCode(65 + cIdx);
          const escaped = String(val)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
          return `<c r="${colLetter}${rowNum}" t="inlineStr"><is><t>${escaped}</t></is></c>`;
        })
        .join('');
      return `<row r="${rowNum}">${cellsXml}</row>`;
    })
    .join('');

  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>${sheetRowsXml}</sheetData>
</worksheet>`;

  const fileName = Buffer.from('xl/worksheets/sheet1.xml', 'utf8');
  const uncompressed = Buffer.from(sheetXml, 'utf8');
  const compressed = zlib.deflateRawSync(uncompressed);

  // Local file header (30 bytes + fileName)
  const localHeader = Buffer.alloc(30 + fileName.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4); // version
  localHeader.writeUInt16LE(0, 6); // flags
  localHeader.writeUInt16LE(8, 8); // deflate
  localHeader.writeUInt16LE(0, 10);
  localHeader.writeUInt16LE(0, 12);
  localHeader.writeUInt32LE(0, 14); // crc ignored by parser
  localHeader.writeUInt32LE(compressed.length, 18);
  localHeader.writeUInt32LE(uncompressed.length, 22);
  localHeader.writeUInt16LE(fileName.length, 26);
  localHeader.writeUInt16LE(0, 28);
  fileName.copy(localHeader, 30);

  const centralDirOffset = localHeader.length + compressed.length;

  // Central directory header (46 bytes + fileName)
  const centralHeader = Buffer.alloc(46 + fileName.length);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(0, 8);
  centralHeader.writeUInt16LE(8, 10); // deflate
  centralHeader.writeUInt16LE(0, 12);
  centralHeader.writeUInt16LE(0, 14);
  centralHeader.writeUInt32LE(0, 16);
  centralHeader.writeUInt32LE(compressed.length, 20);
  centralHeader.writeUInt32LE(uncompressed.length, 24);
  centralHeader.writeUInt16LE(fileName.length, 28);
  centralHeader.writeUInt16LE(0, 30);
  centralHeader.writeUInt16LE(0, 32);
  centralHeader.writeUInt16LE(0, 34);
  centralHeader.writeUInt16LE(0, 36);
  centralHeader.writeUInt32LE(0, 38);
  centralHeader.writeUInt32LE(0, 42); // localHeaderOffset = 0
  fileName.copy(centralHeader, 46);

  // End of Central Directory (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralHeader.length, 12);
  eocd.writeUInt32LE(centralDirOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localHeader, compressed, centralHeader, eocd]);
}

describe('BulkImport (Spreadsheet Parser + Dry Run + Commit)', () => {
  const createMockPrisma = () => {
    const txUserCreate = jest.fn().mockImplementation(async ({ data }) => ({
      id: `user-${data.email}`,
      ...data,
    }));
    const txStudentCreate = jest.fn().mockImplementation(async ({ data }) => ({
      id: `student-${data.rollNumber}`,
      ...data,
    }));
    const txTeacherCreate = jest.fn().mockImplementation(async ({ data }) => ({
      id: `teacher-${data.userId}`,
      ...data,
    }));

    const prisma: any = {
      user: {
        findMany: jest.fn().mockResolvedValue([
          { email: 'existing.student@school.edu', phone: '9876500001' },
        ]),
        create: jest.fn(),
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
        findMany: jest.fn().mockResolvedValue([
          { classId: 'class-10', rollNumber: 'ROLL-EXISTING' },
        ]),
        create: jest.fn(),
      },
      school: {
        findFirst: jest.fn().mockResolvedValue({ id: 'school-1' }),
      },
      $transaction: jest.fn().mockImplementation(async (cb) =>
        cb({
          user: { create: txUserCreate },
          student: { create: txStudentCreate },
          teacher: { create: txTeacherCreate },
        }),
      ),
      _txMocks: { txUserCreate, txStudentCreate, txTeacherCreate },
    };
    return prisma;
  };

  const createMockCache = () => ({
    delByPrefix: jest.fn().mockResolvedValue(undefined),
  });

  it('parses RFC-4180 CSV with BOM and header aliases accurately', () => {
    const csv =
      '\uFEFF"First Name","Last Name",Email,"Phone Number","Roll No",DOB,"Class Name",Section\r\n' +
      'Aarav,"Sharma, Jr.",aarav@school.edu,9876543210,101,2012-05-14,"Class 10th",A\r\n';
    const matrix = parseCsvMatrix(csv);
    const parsed = matrixToParsedRecords(matrix);

    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0].rowNumber).toBe(2);
    expect(parsed.rows[0].data).toMatchObject({
      firstName: 'Aarav',
      lastName: 'Sharma, Jr.',
      email: 'aarav@school.edu',
      phone: '9876543210',
      rollNumber: '101',
      dob: '2012-05-14',
      className: 'Class 10th',
      sectionName: 'A',
    });
  });

  it('parses real ZIP-compressed .xlsx OpenXML workbook', async () => {
    const xlsxBuf = buildMinimalXlsxBuffer([
      ['firstName', 'lastName', 'email', 'phone', 'rollNumber', 'dob', 'className', 'sectionName'],
      ['Riya', 'Patel', 'riya.patel@school.edu', '9123456789', '102', '2013-02-10', 'Class 10th', 'A'],
    ]);

    const parsed = await parseSpreadsheetUpload({
      originalname: 'students.xlsx',
      size: xlsxBuf.length,
      buffer: xlsxBuf,
    });

    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0].data.firstName).toBe('Riya');
    expect(parsed.rows[0].data.email).toBe('riya.patel@school.edu');
  });

  it('runs dry-run without saving to DB and flags Invalid Phone & Duplicate Email', async () => {
    const prisma = createMockPrisma();
    const cache = createMockCache();
    const service = new BulkImportService(prisma, cache as any);

    const csv = [
      'firstName,lastName,email,phone,rollNumber,gender,dob,admissionDate,className,sectionName',
      'Karan,Mehta,karan@school.edu,9876543210,101,MALE,2012-01-15,2024-04-01,Class 10th,A',
      'Bad,Phone,badphone@school.edu,12345,102,MALE,2012-02-15,2024-04-01,Class 10th,A',
      'Dup,Email,existing.student@school.edu,9876543219,103,FEMALE,2012-03-15,2024-04-01,Class 10th,A',
    ].join('\n');

    const preview = await service.dryRunUpload(
      'students',
      { originalname: 'batch.csv', buffer: Buffer.from(csv), size: csv.length },
      { role: 'SCHOOL_ADMIN' as any, schoolId: 'school-1' },
    );

    expect(preview.summary.total).toBe(3);
    expect(preview.summary.validCount).toBe(1);
    expect(preview.summary.errorCount).toBe(2);
    expect(preview.rows[1].errors[0].message).toBe('Invalid Phone');
    expect(preview.rows[2].errors[0].message).toBe('Duplicate Email');
    expect(preview.summary.headline).toContain('1 rows valid hain, 2 rows mein error hai');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('blocks commit if invalid rows exist without skipInvalid, and commits once edited rows are valid', async () => {
    const prisma = createMockPrisma();
    const cache = createMockCache();
    const service = new BulkImportService(prisma, cache as any);

    await expect(
      service.commitImport(
        'students',
        [
          {
            rowNumber: 2,
            data: {
              firstName: 'Bad',
              lastName: 'User',
              email: 'invalid-email',
              phone: '999',
              rollNumber: '105',
              dob: '2012-05-01',
              className: 'Class 10th',
              sectionName: 'A',
            },
          },
        ],
        { role: 'SCHOOL_ADMIN' as any, schoolId: 'school-1' },
      ),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();

    const commitRes = await service.commitImport(
      'students',
      [
        {
          rowNumber: 2,
          data: {
            firstName: 'Fixed',
            lastName: 'Student',
            email: 'fixed.student@school.edu',
            phone: '9876543222',
            rollNumber: '105',
            dob: '2012-05-01',
            className: 'Class 10th',
            sectionName: 'A',
          },
        },
      ],
      { role: 'SCHOOL_ADMIN' as any, schoolId: 'school-1' },
    );

    expect(commitRes.importedCount).toBe(1);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma._txMocks.txStudentCreate).toHaveBeenCalledTimes(1);
    expect(cache.delByPrefix).toHaveBeenCalledWith('students:');
  });
});
