import { ConfigService } from '@nestjs/config';
import { Role } from '@prisma/client';
import * as fs from 'fs';
import sharp from 'sharp';
import { DocumentsService } from '../../documents/documents.service';
import { DocumentType } from '../../documents/dto/upload-document.dto';
import { ExamFormsService } from '../../exam-forms/exam-forms.service';
import { ExportService } from '../../export/export.service';
import { HomeworkService } from '../../homework/homework.service';
import { PdfService } from '../../pdf/pdf.service';
import { R2StorageService } from './r2-storage.service';

function createInMemoryS3Client() {
  const objects = new Map<
    string,
    { body: Buffer; contentType?: string; metadata?: Record<string, string> }
  >();

  const toBuffer = async (body: any): Promise<Buffer> => {
    if (Buffer.isBuffer(body)) return body;
    if (typeof body === 'string') return Buffer.from(body);
    if (body && typeof body.on === 'function') {
      const chunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        body.on('data', (c: any) =>
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)),
        );
        body.on('end', resolve);
        body.on('error', reject);
      });
      return Buffer.concat(chunks);
    }
    return Buffer.from(body);
  };

  const client: any = {
    objects,
    upload: jest.fn((params: any) => ({
      promise: async () => {
        const buf = await toBuffer(params.Body);
        objects.set(params.Key, {
          body: buf,
          contentType: params.ContentType,
          metadata: params.Metadata,
        });
        return { ETag: '"mock-etag"', Key: params.Key };
      },
    })),
    getObject: jest.fn((params: any) => ({
      promise: async () => {
        const item = objects.get(params.Key);
        if (!item) {
          const err: any = new Error('NoSuchKey');
          err.statusCode = 404;
          err.code = 'NoSuchKey';
          throw err;
        }
        return { Body: item.body, ContentType: item.contentType };
      },
    })),
    headObject: jest.fn((params: any) => ({
      promise: async () => {
        if (!objects.has(params.Key)) {
          const err: any = new Error('NotFound');
          err.statusCode = 404;
          err.code = 'NotFound';
          throw err;
        }
        return { ContentLength: objects.get(params.Key)!.body.length };
      },
    })),
    deleteObject: jest.fn((params: any) => ({
      promise: async () => {
        objects.delete(params.Key);
        return {};
      },
    })),
    headBucket: jest.fn(() => ({
      promise: async () => ({}),
    })),
    getSignedUrlPromise: jest.fn(async (_op: string, params: any) => {
      return `https://acct-123.r2.cloudflarestorage.com/${params.Bucket}/${params.Key}?X-Amz-Expires=${params.Expires}`;
    }),
  };

  return client;
}

describe('Cloudflare R2 Storage Integration (PDFs, Images, Admit Cards & ID Cards)', () => {
  function createR2Service(overrides: Record<string, string> = {}) {
    const mockClient = createInMemoryS3Client();
    const cfg = new ConfigService({
      R2_ACCOUNT_ID: 'acct-123',
      R2_ACCESS_KEY_ID: 'r2-access-key',
      R2_SECRET_ACCESS_KEY: 'r2-secret-key',
      R2_BUCKET: 'school-erp-bucket',
      R2_REGION: 'auto',
      ...overrides,
    });
    const service = new R2StorageService(cfg, mockClient);
    return { service, mockClient };
  }

  it('configures R2 endpoint, normalizes keys, uploads buffers, signs URLs, and pings bucket', async () => {
    const { service, mockClient } = createR2Service({
      R2_PUBLIC_URL: 'https://cdn.vidyamandir.in/',
    });

    expect(service.isEnabled()).toBe(true);
    expect(service.getStatus()).toEqual({
      enabled: true,
      provider: 'cloudflare-r2',
      bucket: 'school-erp-bucket',
      endpoint: 'https://acct-123.r2.cloudflarestorage.com',
      region: 'auto',
      publicUrlConfigured: true,
    });

    expect(service.normalizeKey('/schools/../sch-1/pdfs/test.pdf')).toBe(
      'schools/sch-1/pdfs/test.pdf',
    );

    const res = await service.uploadBuffer(
      '/schools/sch-1/pdfs/sample.pdf',
      Buffer.from('%PDF-1.4 sample'),
      'application/pdf',
    );

    expect(res.key).toBe('schools/sch-1/pdfs/sample.pdf');
    expect(res.publicUrl).toBe(
      'https://cdn.vidyamandir.in/schools/sch-1/pdfs/sample.pdf',
    );
    expect(mockClient.objects.has('schools/sch-1/pdfs/sample.pdf')).toBe(true);

    const downloaded = await service.getObjectBuffer('schools/sch-1/pdfs/sample.pdf');
    expect(downloaded?.toString('utf8')).toBe('%PDF-1.4 sample');

    const signed = await service.getSignedDownloadUrl(
      'schools/sch-1/pdfs/sample.pdf',
      { fileName: 'sample.pdf' },
    );
    expect(signed).toContain('r2.cloudflarestorage.com/school-erp-bucket/schools/sch-1/pdfs/sample.pdf');

    const health = await service.ping();
    expect(health.connected).toBe(true);
    expect(health.detail).toContain('school-erp-bucket');
  });

  it('uploads student image & PDF documents to R2, serves signed URLs/downloads, and deletes from R2', async () => {
    const { service: r2, mockClient } = createR2Service();
    const docsDb = new Map<string, any>();

    const mockPrisma: any = {
      student: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'stu-1',
          schoolId: 'sch-1',
          rollNumber: '101',
          user: { id: 'u-stu-1', firstName: 'Aarav', lastName: 'Sharma' },
        }),
        findFirst: jest.fn().mockResolvedValue({ id: 'stu-1' }),
      },
      document: {
        create: jest.fn().mockImplementation(({ data }) => {
          const rec = { id: `doc-${docsDb.size + 1}`, createdAt: new Date(), ...data };
          docsDb.set(rec.id, rec);
          return Promise.resolve({
            ...rec,
            student: { id: 'stu-1', user: { id: 'u-stu-1', firstName: 'Aarav', lastName: 'Sharma' } },
            uploadedByUser: { id: 'adm-1', firstName: 'Admin', lastName: 'User' },
          });
        }),
        findUnique: jest.fn().mockImplementation(({ where }) =>
          Promise.resolve(docsDb.get(where.id) || null),
        ),
        findMany: jest.fn().mockImplementation(() =>
          Promise.resolve(Array.from(docsDb.values())),
        ),
        count: jest.fn().mockImplementation(() => Promise.resolve(docsDb.size)),
        delete: jest.fn().mockImplementation(({ where }) => {
          const existing = docsDb.get(where.id);
          docsDb.delete(where.id);
          return Promise.resolve(existing);
        }),
      },
    };

    const docsSvc = new DocumentsService(mockPrisma, r2);
    const pngBuf = await sharp({
      create: { width: 200, height: 200, channels: 3, background: { r: 20, g: 90, b: 180 } },
    })
      .png()
      .toBuffer();

    const adminUser = { userId: 'adm-1', role: Role.SCHOOL_ADMIN, schoolId: 'sch-1' };
    const imgDoc = await docsSvc.uploadDocument(
      {
        studentId: 'stu-1',
        fileName: 'avatar.png',
        fileType: 'image/png',
        documentType: DocumentType.IDENTITY,
      },
      { buffer: pngBuf, mimetype: 'image/png', size: pngBuf.length },
      adminUser,
    );

    expect(imgDoc.s3Key).toMatch(/^schools\/sch-1\/documents\/stu-1\/.*\.webp$/);
    expect(imgDoc.s3Url).toContain('r2.cloudflarestorage.com');
    expect(imgDoc.thumbnailUrl).toContain('r2.cloudflarestorage.com');
    expect(mockClient.objects.has(imgDoc.s3Key)).toBe(true);

    const pdfBuf = Buffer.from('%PDF-1.4 Birth Certificate');
    const pdfDoc = await docsSvc.uploadDocument(
      {
        studentId: 'stu-1',
        fileName: 'birth.pdf',
        fileType: 'application/pdf',
        documentType: DocumentType.CERTIFICATE,
      },
      { buffer: pdfBuf, mimetype: 'application/pdf', size: pdfBuf.length },
      adminUser,
    );

    expect(pdfDoc.s3Key).toMatch(/^schools\/sch-1\/documents\/stu-1\/.*\.pdf$/);
    const signedUrlInfo = await docsSvc.getDocumentUrl(pdfDoc.id, {
      userId: 'u-stu-1',
      role: Role.STUDENT,
      schoolId: 'sch-1',
    });
    expect(signedUrlInfo.downloadUrl).toContain(pdfDoc.s3Key);

    const downloadedFile = await docsSvc.getDocumentFile(pdfDoc.id, adminUser);
    expect(downloadedFile.buffer.toString('utf8')).toBe('%PDF-1.4 Birth Certificate');

    await docsSvc.remove(imgDoc.id, adminUser);
    expect(mockClient.objects.has(imgDoc.s3Key)).toBe(false);
  });

  it('uploads student portrait photos, admit cards, CR80 ID cards, and bulk PDFs directly to R2', async () => {
    const { service: r2, mockClient } = createR2Service({
      R2_PUBLIC_URL: 'https://cdn.school.test',
    });
    const storedLogs: Array<{ id: string; level: string; message: string; createdAt: Date }> = [];

    const studentRecord = {
      id: 'stu-r2-1',
      userId: 'u-stu-r2-1',
      rollNumber: '501',
      classId: 'cls-r2',
      schoolId: 'sch-r2',
      user: { id: 'u-stu-r2-1', firstName: 'Ananya', lastName: 'Joshi', phone: '9876543210', email: 'ananya@test.in' },
      class: { id: 'cls-r2', name: 'Class 12' },
      section: { id: 'sec-a', name: 'A' },
      school: { id: 'sch-r2', name: 'R2 Academy', code: 'R2A', address: 'Jaipur', phone: '0141-111222' },
      parents: [{ userId: 'u-par-r2', fatherName: 'Mohan Joshi', user: { id: 'u-par-r2', firstName: 'Mohan', lastName: 'Joshi', phone: '9876543210' } }],
    };

    const exam = {
      id: 'ex-r2',
      name: 'Board Pre-Test',
      type: 'FINAL',
      date: new Date(Date.UTC(2026, 11, 22)),
      totalMarks: 100,
      passingMarks: 33,
      classId: 'cls-r2',
      class: { id: 'cls-r2', name: 'Class 12', schoolId: 'sch-r2' },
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
          const row = { id: `log-${storedLogs.length + 1}`, ...data, createdAt: new Date() };
          storedLogs.unshift(row);
          return Promise.resolve(row);
        }),
      },
    };

    const mockPrisma: any = {
      student: {
        findUnique: jest.fn().mockResolvedValue(studentRecord),
        findMany: jest.fn().mockResolvedValue([studentRecord]),
      },
      exam: {
        findUnique: jest.fn().mockResolvedValue(exam),
        findMany: jest.fn().mockResolvedValue([exam]),
        findFirst: jest.fn().mockResolvedValue(exam),
      },
      class: {
        findUnique: jest.fn().mockResolvedValue({ id: 'cls-r2', name: 'Class 12', schoolId: 'sch-r2' }),
      },
      document: {
        create: jest.fn().mockResolvedValue({ id: 'doc-photo-1' }),
      },
      fee: {
        create: jest.fn().mockResolvedValue({ id: 'fee-r2-1' }),
        update: jest.fn().mockResolvedValue({ id: 'fee-r2-1', status: 'PAID' }),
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

    const svc = new ExamFormsService(
      mockPrisma,
      new ConfigService({ JWT_SECRET: 'r2-exam-secret', FRONTEND_URL: 'http://localhost:3001' }),
      undefined,
      undefined,
      r2,
    );

    const admin = { userId: 'adm-r2', role: Role.SCHOOL_ADMIN, schoolId: 'sch-r2' };
    const parent = { userId: 'u-par-r2', role: Role.PARENT, schoolId: 'sch-r2' };

    const rawPng = await sharp({
      create: { width: 600, height: 600, channels: 3, background: { r: 80, g: 130, b: 200 } },
    })
      .png()
      .toBuffer();

    const photoRes = await svc.uploadStudentPhoto(
      'stu-r2-1',
      { buffer: rawPng, mimetype: 'image/png', size: rawPng.length },
      parent,
    );

    expect(photoRes.photoUrl).toBe('https://cdn.school.test/schools/sch-r2/photos/stu-r2-1.png');
    expect(photoRes.thumbnailUrl).toBe('https://cdn.school.test/schools/sch-r2/photos/stu-r2-1_thumb.webp');
    expect(mockClient.objects.has('schools/sch-r2/photos/stu-r2-1.png')).toBe(true);
    expect(mockClient.objects.has('schools/sch-r2/photos/stu-r2-1_thumb.webp')).toBe(true);

    const form = await svc.submitExamForm(
      { studentId: 'stu-r2-1', examId: 'ex-r2', subjects: ['Physics'], examFeeAmount: 0 },
      parent,
    );
    const approved = await svc.approveExamForm(form.id, { autoAssignRoom: true }, admin);

    expect(approved.admitCardKey).toBe(`schools/sch-r2/admit-cards/admit-card-${form.id}.pdf`);
    expect(mockClient.objects.has(approved.admitCardKey!)).toBe(true);
    expect(
      mockClient.objects.get(approved.admitCardKey!)!.body.subarray(0, 5).toString('utf8'),
    ).toBe('%PDF-');

    const idCard = await svc.generateSingleIdCardPdf('stu-r2-1', parent);
    expect(idCard.buffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    expect(mockClient.objects.has('schools/sch-r2/id-cards/id-card-cr80-stu-r2-1.pdf')).toBe(true);

    const bulkResult = await svc.processBulkJob(
      {
        type: 'bulk-id-cards',
        classId: 'cls-r2',
        schoolId: 'sch-r2',
        requestedByUserId: 'adm-r2',
      },
      async () => undefined,
    );

    expect(bulkResult.r2Key).toBe(`schools/sch-r2/id-cards/bulk/${bulkResult.fileName}`);
    expect(bulkResult.publicUrl).toBe(
      `https://cdn.school.test/schools/sch-r2/id-cards/bulk/${bulkResult.fileName}`,
    );
    expect(mockClient.objects.has(bulkResult.r2Key!)).toBe(true);

    const resolvedBulk = await svc.resolveSecureDownload(
      bulkResult.fileName,
      'sch-r2',
      Role.SCHOOL_ADMIN,
    );
    expect(resolvedBulk.buffer?.subarray(0, 5).toString('utf8')).toBe('%PDF-');
  });

  it('uploads PdfService & ExportService generated PDFs to R2 and serves them back without local disk persistence', async () => {
    const { service: r2, mockClient } = createR2Service({
      R2_PUBLIC_URL: 'https://cdn.school.test',
    });

    const mockPrisma: any = {
      student: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'stu-pdf-r2',
          schoolId: 'sch-r2',
          rollNumber: '11',
          dob: new Date('2012-03-10'),
          user: { firstName: 'Riya', lastName: 'Sen', email: 'riya@test.in' },
          class: { name: 'Class 9' },
          section: { name: 'B' },
          school: { name: 'R2 Academy', address: 'Jaipur', code: 'R2A', phone: '999999' },
          exams: [{ marks: 94, exam: { name: 'Finals', type: 'FINAL', totalMarks: 100 } }],
          parents: [],
        }),
      },
    };

    const pdfSvc = new PdfService(mockPrisma, undefined, undefined, undefined, r2);
    const pdfRes = await pdfSvc.processPdfJob(
      {
        type: 'report-card',
        targetId: 'stu-pdf-r2',
        schoolId: 'sch-r2',
        requestedByUserId: 'adm-1',
      },
      async () => undefined,
    );

    expect(pdfRes.r2Key).toBe(`schools/sch-r2/pdfs/${pdfRes.fileName}`);
    expect(pdfRes.publicUrl).toBe(`https://cdn.school.test/schools/sch-r2/pdfs/${pdfRes.fileName}`);
    expect(mockClient.objects.has(pdfRes.r2Key!)).toBe(true);

    const downloadedPdf = await pdfSvc.resolveDownloadFile(
      pdfRes.fileName,
      'sch-r2',
      Role.SCHOOL_ADMIN,
    );
    expect(downloadedPdf.buffer?.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    expect(fs.existsSync(`uploads/pdfs/sch-r2/${pdfRes.fileName}`)).toBe(false);

    const exportSvc = new ExportService(
      {
        resolveSchoolId: jest.fn().mockResolvedValue('sch-r2'),
        buildDataset: jest.fn().mockResolvedValue({
          title: 'Fee Report',
          fileNameBase: 'fee-report',
          columns: [{ header: 'Student', key: 'student', width: 20 }],
          rows: [{ student: 'Riya Sen' }],
        }),
      } as any,
      undefined,
      undefined,
      r2,
      mockPrisma,
    );

    const syncExport = await exportSvc.handleExportRequest(
      'fee-collection',
      { format: 'pdf' },
      { userId: 'adm-1', role: Role.SCHOOL_ADMIN, schoolId: 'sch-r2' },
    );
    expect(syncExport.mode).toBe('sync');
    const exportedKeys = Array.from(
      mockClient.objects.keys() as Iterable<string>,
    ).filter((k: string) => k.startsWith('schools/sch-r2/exports/'));
    expect(exportedKeys.length).toBe(1);

    const asyncExport = await exportSvc.processExportJob(
      {
        type: 'fee-collection',
        format: 'pdf',
        query: {},
        schoolId: 'sch-r2',
        requestedByUserId: 'adm-1',
        requestedByRole: Role.SCHOOL_ADMIN,
      },
      async () => undefined,
    );
    expect(asyncExport.r2Key).toBe(`schools/sch-r2/exports/${asyncExport.fileName}`);
    const resolvedExport = await exportSvc.resolveDownloadFile(
      asyncExport.fileName,
      'sch-r2',
      Role.SCHOOL_ADMIN,
    );
    expect(resolvedExport.buffer?.subarray(0, 5).toString('utf8')).toBe('%PDF-');
  });

  it('uploads teacher homework photos and PDFs to R2, resolves URLs, downloads, and cleans up on delete', async () => {
    const { service: r2, mockClient } = createR2Service({
      R2_PUBLIC_URL: 'https://cdn.homework.test',
    });

    const hwLogs: Array<{ id: string; level: string; message: string; createdAt: Date }> = [];
    const hwRecord = {
      id: 'hw-r2-1',
      title: 'Quadratic Equations Set 1',
      description: 'Solve uploaded board worksheet photos',
      classId: 'cls-10',
      subjectId: 'sub-math',
      teacherId: 'tch-1',
      dueDate: new Date(Date.now() + 86400000),
      createdAt: new Date(),
      class: { id: 'cls-10', name: 'Class 10th', schoolId: 'sch-hw' },
      subject: { id: 'sub-math', name: 'Mathematics', code: 'MATH10' },
      teacher: { id: 'tch-1', user: { id: 'u-tch-1', firstName: 'Rajesh', lastName: 'Sharma' } },
    };

    const mockPrisma: any = {
      teacher: {
        findFirst: jest.fn().mockResolvedValue({ id: 'tch-1', schoolId: 'sch-hw', userId: 'u-tch-1' }),
      },
      class: {
        findUnique: jest.fn().mockResolvedValue({ id: 'cls-10', name: 'Class 10th', schoolId: 'sch-hw' }),
      },
      subject: {
        findUnique: jest.fn().mockResolvedValue({ id: 'sub-math', schoolId: 'sch-hw', teacherId: 'tch-1' }),
      },
      homework: {
        create: jest.fn().mockResolvedValue(hwRecord),
        findMany: jest.fn().mockResolvedValue([hwRecord]),
        findUnique: jest.fn().mockResolvedValue(hwRecord),
        count: jest.fn().mockResolvedValue(1),
        delete: jest.fn().mockResolvedValue(hwRecord),
      },
      systemLog: {
        findFirst: jest.fn().mockImplementation(async ({ where }: any) => {
          return (
            hwLogs
              .slice()
              .reverse()
              .find(
                (l) =>
                  l.level === where.level &&
                  (!where.message?.startsWith || l.message.startsWith(where.message.startsWith)),
              ) || null
          );
        }),
        findMany: jest.fn().mockImplementation(async ({ where }: any) => {
          return hwLogs.filter((l) => {
            if (where.level && l.level !== where.level) return false;
            if (where.message?.startsWith && !l.message.startsWith(where.message.startsWith)) {
              return false;
            }
            if (Array.isArray(where.OR)) {
              return where.OR.some((clause: any) =>
                clause.message?.contains ? l.message.includes(clause.message.contains) : false,
              );
            }
            return true;
          });
        }),
        create: jest.fn().mockImplementation(async ({ data }: any) => {
          const item = { id: `log-${hwLogs.length + 1}`, ...data, createdAt: new Date() };
          hwLogs.push(item);
          return item;
        }),
        update: jest.fn().mockImplementation(async ({ where, data }: any) => {
          const target = hwLogs.find((l) => l.id === where.id);
          if (target) Object.assign(target, data);
          return target;
        }),
        deleteMany: jest.fn().mockImplementation(async ({ where }: any) => {
          let removed = 0;
          for (let i = hwLogs.length - 1; i >= 0; i--) {
            if (Array.isArray(where.id?.in)) {
              if (where.id.in.includes(hwLogs[i].id)) {
                hwLogs.splice(i, 1);
                removed += 1;
              }
              continue;
            }
            if (
              hwLogs[i].level === where.level &&
              (!where.message?.startsWith || hwLogs[i].message.startsWith(where.message.startsWith))
            ) {
              hwLogs.splice(i, 1);
              removed += 1;
            }
          }
          return { count: removed };
        }),
      },
    };

    const hwService = new HomeworkService(mockPrisma, r2);
    const teacherUser = { userId: 'u-tch-1', role: Role.TEACHER, schoolId: 'sch-hw' };

    const created = await hwService.create(
      {
        title: hwRecord.title,
        description: hwRecord.description,
        classId: 'cls-10',
        subjectId: 'sub-math',
        dueDate: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
      },
      teacherUser,
    );
    expect(created.attachments).toEqual([]);

    const photoPng = await sharp({
      create: { width: 160, height: 120, channels: 3, background: { r: 240, g: 240, b: 255 } },
    })
      .png()
      .toBuffer();

    const pdfBuf = Buffer.from('%PDF-1.4 Homework Sheet');

    const uploadRes = await hwService.uploadAttachments(
      'hw-r2-1',
      [
        {
          originalname: 'board-notes.png',
          mimetype: 'image/png',
          size: photoPng.length,
          buffer: photoPng,
        },
        {
          originalname: 'worksheet.pdf',
          mimetype: 'application/pdf',
          size: pdfBuf.length,
          buffer: pdfBuf,
        },
      ],
      teacherUser,
    );

    expect(uploadRes.attachments).toHaveLength(2);
    const imgAtt = uploadRes.attachments[0];
    const pdfAtt = uploadRes.attachments[1];

    expect(imgAtt.key).toMatch(/^schools\/sch-hw\/homework\/hw-r2-1\/.*\.webp$/);
    expect(imgAtt.thumbnailKey).toMatch(/^schools\/sch-hw\/thumbnails\/hw_hw-r2-1_thumb_.*\.webp$/);
    expect(imgAtt.url).toBe(`https://cdn.homework.test/${imgAtt.key}`);
    expect(imgAtt.thumbnailUrl).toBe(`https://cdn.homework.test/${imgAtt.thumbnailKey}`);
    expect(mockClient.objects.has(imgAtt.key)).toBe(true);
    expect(mockClient.objects.has(imgAtt.thumbnailKey!)).toBe(true);

    expect(pdfAtt.key).toMatch(/^schools\/sch-hw\/homework\/hw-r2-1\/.*\.pdf$/);
    expect(mockClient.objects.has(pdfAtt.key)).toBe(true);

    const listRes = await hwService.findAll({} as any, teacherUser);
    expect(listRes.data[0].attachments).toHaveLength(2);
    expect(listRes.data[0].attachmentUrl).toBe(imgAtt.url);

    const dl = await hwService.downloadAttachment('hw-r2-1', imgAtt.id, teacherUser);
    expect(dl.mimeType).toBe('image/webp');
    expect(dl.buffer.length).toBeGreaterThan(20);

    const afterRemoveOne = await hwService.removeAttachment('hw-r2-1', imgAtt.id, teacherUser);
    expect(afterRemoveOne.attachments).toHaveLength(1);
    expect(mockClient.objects.has(imgAtt.key)).toBe(false);
    expect(mockClient.objects.has(imgAtt.thumbnailKey!)).toBe(false);
    expect(mockClient.objects.has(pdfAtt.key)).toBe(true);

    await hwService.remove('hw-r2-1', teacherUser);
    expect(mockClient.objects.has(pdfAtt.key)).toBe(false);
    expect(hwLogs).toHaveLength(0);
  });
});

