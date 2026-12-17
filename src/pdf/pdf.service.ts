import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import * as crypto from 'crypto';
import * as fs from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PDFDocument = require('pdfkit');
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { JOB_NAMES, QUEUE_NAMES } from '../queue/queue.constants';
import { QueueService } from '../queue/queue.service';
import { JobProgressSnapshot } from '../queue/queue.types';
import { ExamFormsService } from '../exam-forms/exam-forms.service';
import { renderCr80IdCardsPdfToFile } from '../exam-forms/exam-docs-pdf.renderer';
import { R2StorageService } from '../common/storage/r2-storage.service';

export type PdfJobType =
  | 'report-card'
  | 'class-report-cards'
  | 'fee-receipt'
  | 'id-card';

export interface QueuedPdfJobPayload {
  type: PdfJobType;
  targetId: string;
  examId?: string;
  schoolId: string;
  requestedByUserId: string;
}

const PDF_UPLOAD_ROOT = join(process.cwd(), 'uploads', 'pdfs');

function sanitizeSegment(value: string): string {
  return String(value || 'default').replace(/[^a-zA-Z0-9_-]/g, '');
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function calculateGrade(pct: number): string {
  if (pct >= 90) return 'A+';
  if (pct >= 80) return 'A';
  if (pct >= 70) return 'B+';
  if (pct >= 60) return 'B';
  if (pct >= 50) return 'C+';
  if (pct >= 40) return 'C';
  if (pct >= 33) return 'D';
  return 'F';
}

@Injectable()
export class PdfService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly queueService?: QueueService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly examFormsService?: ExamFormsService,
    @Optional() private readonly r2Storage?: R2StorageService,
  ) {}

  private async resolveSchoolId(currentUser: {
    role: Role;
    schoolId?: string;
  }): Promise<string> {
    if (currentUser.schoolId) return currentUser.schoolId;
    if (currentUser.role === Role.SUPER_ADMIN) {
      const first = await this.prisma.school.findFirst({ select: { id: true } });
      if (first) return first.id;
    }
    throw new ForbiddenException('User must belong to a school');
  }

  private async assertStudentOwnershipIfScoped(
    studentId: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ): Promise<void> {
    if (
      currentUser.role !== Role.STUDENT &&
      currentUser.role !== Role.PARENT
    ) {
      return;
    }

    const student = await this.prisma.student.findUnique({
      where: { id: studentId },
      select: {
        userId: true,
        parents: { select: { userId: true } },
      },
    });
    if (!student) {
      throw new NotFoundException('Student not found');
    }

    if (currentUser.role === Role.STUDENT && student.userId !== currentUser.userId) {
      throw new ForbiddenException('Access denied to another student document');
    }

    if (
      currentUser.role === Role.PARENT &&
      !student.parents.some((p) => p.userId === currentUser.userId)
    ) {
      throw new ForbiddenException('Access denied to unlinked student document');
    }
  }

  async enqueueReportCard(
    studentId: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
    examId?: string,
  ) {
    const schoolId = await this.resolveSchoolId(currentUser);
    await this.assertStudentOwnershipIfScoped(studentId, currentUser);
    return this.enqueueJob({
      type: 'report-card',
      targetId: studentId,
      examId,
      schoolId,
      requestedByUserId: currentUser.userId,
    }, JOB_NAMES.GENERATE_REPORT_CARD);
  }

  async enqueueClassReportCards(
    classId: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
    examId?: string,
  ) {
    const schoolId = await this.resolveSchoolId(currentUser);
    return this.enqueueJob({
      type: 'class-report-cards',
      targetId: classId,
      examId,
      schoolId,
      requestedByUserId: currentUser.userId,
    }, JOB_NAMES.GENERATE_CLASS_REPORT_CARDS);
  }

  async enqueueFeeReceipt(
    feeId: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    const schoolId = await this.resolveSchoolId(currentUser);
    if (currentUser.role === Role.PARENT || currentUser.role === Role.STUDENT) {
      const fee = await this.prisma.fee.findUnique({
        where: { id: feeId },
        select: { studentId: true },
      });
      if (!fee) {
        throw new NotFoundException('Fee record not found');
      }
      await this.assertStudentOwnershipIfScoped(fee.studentId, currentUser);
    }
    return this.enqueueJob({
      type: 'fee-receipt',
      targetId: feeId,
      schoolId,
      requestedByUserId: currentUser.userId,
    }, JOB_NAMES.GENERATE_FEE_RECEIPT);
  }

  async enqueueIdCard(
    studentId: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    const schoolId = await this.resolveSchoolId(currentUser);
    await this.assertStudentOwnershipIfScoped(studentId, currentUser);
    return this.enqueueJob({
      type: 'id-card',
      targetId: studentId,
      schoolId,
      requestedByUserId: currentUser.userId,
    }, JOB_NAMES.GENERATE_ID_CARD);
  }

  private async enqueueJob(payload: QueuedPdfJobPayload, jobName: string) {
    if (!this.queueService) {
      throw new BadRequestException('Queue service is not initialized');
    }
    const queued = await this.queueService.enqueue<QueuedPdfJobPayload>(
      QUEUE_NAMES.PDF_GENERATION,
      jobName,
      payload,
    );
    return {
      message: 'PDF generation started in background. Ready hone par Notification Bell mein link milega.',
      jobId: queued.jobId,
      queue: queued.queue,
      status: queued.status,
      mode: queued.mode,
      type: payload.type,
    };
  }

  async processPdfJob(
    payload: QueuedPdfJobPayload,
    onProgress: (progress: JobProgressSnapshot) => Promise<void>,
  ) {
    await onProgress({ percentage: 10, stage: 'Preparing PDF data...' });

    const useR2 = Boolean(this.r2Storage?.isEnabled());
    const safeSchool = sanitizeSegment(payload.schoolId);
    const outDir = useR2
      ? join(tmpdir(), 'school-erp-pdfs', safeSchool)
      : join(PDF_UPLOAD_ROOT, safeSchool);
    await fs.promises.mkdir(outDir, { recursive: true });

    const fileName = `${payload.type}-${sanitizeSegment(payload.targetId)}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.pdf`;
    const filePath = join(outDir, fileName);

    let titleLabel = 'Document PDF';
    let statSize = 0;
    const downloadUrl = `/pdf/download/${fileName}`;
    let publicUrl = `/uploads/pdfs/${safeSchool}/${fileName}`;
    let r2Key: string | undefined;

    try {
      if (payload.type === 'report-card') {
        titleLabel = await this.buildStudentReportCardPdf(
          payload.targetId,
          payload.schoolId,
          filePath,
          payload.examId,
        );
      } else if (payload.type === 'class-report-cards') {
        titleLabel = await this.buildClassReportCardsPdf(
          payload.targetId,
          payload.schoolId,
          filePath,
          payload.examId,
          onProgress,
        );
      } else if (payload.type === 'fee-receipt') {
        titleLabel = await this.buildFeeReceiptPdf(
          payload.targetId,
          payload.schoolId,
          filePath,
        );
      } else if (payload.type === 'id-card') {
        titleLabel = await this.buildStudentIdCardPdf(
          payload.targetId,
          payload.schoolId,
          filePath,
        );
      } else {
        throw new BadRequestException(`Unsupported PDF type: ${payload.type}`);
      }

      const stat = await fs.promises.stat(filePath);
      statSize = stat.size;

      if (useR2 && this.r2Storage) {
        const uploaded = await this.r2Storage.uploadFile(
          `schools/${safeSchool}/pdfs/${fileName}`,
          filePath,
          'application/pdf',
          {
            cacheControl: 'private, max-age=86400',
            contentDisposition: `attachment; filename="${fileName}"`,
            metadata: {
              schoolId: payload.schoolId,
              type: payload.type,
              targetId: payload.targetId,
            },
          },
        );
        r2Key = uploaded.key;
        publicUrl = uploaded.publicUrl || uploaded.url;
      }
    } finally {
      if (useR2) {
        await fs.promises.unlink(filePath).catch(() => undefined);
      }
    }

    if (this.notificationsService && payload.requestedByUserId) {
      await this.notificationsService
        .create({
          userId: payload.requestedByUserId,
          schoolId: payload.schoolId,
          title: `PDF Ready: ${titleLabel}`,
          message: `${titleLabel} generate ho gaya hai. Download: ${downloadUrl}`,
          type: 'SYSTEM',
        })
        .catch(() => undefined);
    }

    await onProgress({ percentage: 100, stage: 'PDF Ready' });

    return {
      fileName,
      downloadUrl,
      publicUrl,
      ...(r2Key ? { r2Key } : {}),
      sizeBytes: statSize,
      title: titleLabel,
    };
  }

  async resolveDownloadFilePath(
    rawFileName: string,
    schoolId?: string,
    role?: Role,
  ): Promise<string> {
    const safeFile = basename(rawFileName);
    if (!safeFile || safeFile !== rawFileName || !safeFile.endsWith('.pdf')) {
      throw new BadRequestException('Invalid PDF filename');
    }

    if (schoolId) {
      const scopedPath = join(PDF_UPLOAD_ROOT, sanitizeSegment(schoolId), safeFile);
      if (fs.existsSync(scopedPath)) {
        return scopedPath;
      }
    }

    if (role === Role.SUPER_ADMIN && fs.existsSync(PDF_UPLOAD_ROOT)) {
      const dirs = await fs.promises.readdir(PDF_UPLOAD_ROOT, {
        withFileTypes: true,
      });
      for (const dir of dirs) {
        if (!dir.isDirectory()) continue;
        const candidate = join(PDF_UPLOAD_ROOT, dir.name, safeFile);
        if (fs.existsSync(candidate)) return candidate;
      }
    }

    throw new NotFoundException('Generated PDF file not found');
  }

  async resolveDownloadFile(
    rawFileName: string,
    schoolId?: string,
    role?: Role,
  ): Promise<{ filePath?: string; buffer?: Buffer; fileName: string }> {
    const safeFile = basename(rawFileName);
    if (!safeFile || safeFile !== rawFileName || !safeFile.endsWith('.pdf')) {
      throw new BadRequestException('Invalid PDF filename');
    }

    try {
      const localPath = await this.resolveDownloadFilePath(
        safeFile,
        schoolId,
        role,
      );
      return { filePath: localPath, fileName: safeFile };
    } catch (err) {
      if (!(err instanceof NotFoundException) || !this.r2Storage?.isEnabled()) {
        throw err;
      }
    }

    const schoolIdsToCheck: string[] = [];
    if (schoolId) {
      schoolIdsToCheck.push(sanitizeSegment(schoolId));
    } else if (role === Role.SUPER_ADMIN) {
      const schools = await this.prisma.school.findMany({
        select: { id: true },
        take: 100,
      });
      schools.forEach((s) => schoolIdsToCheck.push(sanitizeSegment(s.id)));
    }

    for (const sSeg of schoolIdsToCheck) {
      const buffer = await this.r2Storage
        .getObjectBuffer(`schools/${sSeg}/pdfs/${safeFile}`)
        .catch(() => null);
      if (buffer) {
        return { buffer, fileName: safeFile };
      }
    }

    throw new NotFoundException('Generated PDF file not found');
  }

  private async renderPdfToFile(
    filePath: string,
    drawFn: (doc: any) => void | Promise<void>,
  ): Promise<void> {
    await new Promise<void>(async (resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', margin: 48 });
      const stream = fs.createWriteStream(filePath);
      stream.on('finish', resolve);
      stream.on('error', reject);
      doc.on('error', reject);
      doc.pipe(stream);

      try {
        await drawFn(doc);
        doc.end();
      } catch (err) {
        doc.end();
        reject(err);
      }
    });
  }

  private drawReportCardPage(doc: any, school: any, student: any, results: any[]) {
    doc
      .fontSize(20)
      .fillColor('#1e293b')
      .text(school?.name || 'School ERP Institution', { align: 'center' });
    doc
      .fontSize(10)
      .fillColor('#64748b')
      .text(school?.address || 'Official Academic Report Card', { align: 'center' });
    doc.moveDown(0.5);
    doc
      .fontSize(14)
      .fillColor('#4f46e5')
      .text('OFFICIAL STUDENT REPORT CARD', { align: 'center' });
    doc.moveDown(1);

    const fullName = `${student.user?.firstName || ''} ${student.user?.lastName || ''}`.trim();
    doc.fontSize(11).fillColor('#0f172a');
    doc.text(`Student Name: ${fullName}`);
    doc.text(`Roll Number: ${student.rollNumber}`);
    doc.text(
      `Class: ${student.class?.name || 'N/A'}${student.section?.name ? ` - ${student.section.name}` : ''}`,
    );
    doc.text(`Generated Date: ${new Date().toLocaleDateString('en-IN')}`);
    doc.moveDown(1);

    doc.fontSize(12).fillColor('#1e293b').text('Academic Performance');
    doc.moveDown(0.4);

    if (results.length === 0) {
      doc.fontSize(10).fillColor('#64748b').text('No exam marks recorded yet.');
      return;
    }

    let obtained = 0;
    let totalMax = 0;

    for (const r of results) {
      const maxMarks = r.exam?.totalMarks || 100;
      const pct = maxMarks > 0 ? (r.marks / maxMarks) * 100 : 0;
      obtained += r.marks;
      totalMax += maxMarks;
      doc
        .fontSize(10)
        .fillColor('#0f172a')
        .text(
          `• ${r.exam?.name || 'Exam'} (${r.exam?.type || 'TERM'}): ${r.marks}/${maxMarks} (${pct.toFixed(1)}% - Grade ${calculateGrade(pct)})`,
        );
    }

    const overallPct = totalMax > 0 ? (obtained / totalMax) * 100 : 0;
    doc.moveDown(0.8);
    doc
      .fontSize(12)
      .fillColor('#047857')
      .text(
        `Overall Total: ${obtained}/${totalMax} (${overallPct.toFixed(2)}% | Grade ${calculateGrade(overallPct)})`,
      );
  }

  private async buildStudentReportCardPdf(
    studentId: string,
    schoolId: string,
    filePath: string,
    examId?: string,
  ): Promise<string> {
    const student = await this.prisma.student.findUnique({
      where: { id: studentId },
      include: {
        user: { select: { firstName: true, lastName: true, email: true } },
        class: { select: { name: true } },
        section: { select: { name: true } },
        school: true,
        exams: {
          where: examId ? { examId } : undefined,
          include: { exam: true },
        },
      },
    });

    if (!student || student.schoolId !== schoolId) {
      throw new NotFoundException('Student not found in school');
    }

    await this.renderPdfToFile(filePath, (doc) => {
      this.drawReportCardPage(doc, student.school, student, student.exams || []);
    });

    return `Report Card (${student.user.firstName} ${student.user.lastName})`;
  }

  private async buildClassReportCardsPdf(
    classId: string,
    schoolId: string,
    filePath: string,
    examId: string | undefined,
    onProgress: (progress: JobProgressSnapshot) => Promise<void>,
  ): Promise<string> {
    const classEntity = await this.prisma.class.findUnique({
      where: { id: classId },
      include: { school: true },
    });

    if (!classEntity || classEntity.schoolId !== schoolId) {
      throw new NotFoundException('Class not found in school');
    }

    const students = await this.prisma.student.findMany({
      where: { classId, schoolId },
      orderBy: { rollNumber: 'asc' },
      include: {
        user: { select: { firstName: true, lastName: true } },
        class: { select: { name: true } },
        section: { select: { name: true } },
        exams: {
          where: examId ? { examId } : undefined,
          include: { exam: true },
        },
      },
    });

    if (students.length === 0) {
      throw new BadRequestException('No students found in this class');
    }

    await this.renderPdfToFile(filePath, async (doc) => {
      for (let i = 0; i < students.length; i += 1) {
        if (i > 0) doc.addPage();
        this.drawReportCardPage(
          doc,
          classEntity.school,
          students[i],
          students[i].exams || [],
        );
        const pct = Math.min(
          95,
          15 + Math.round(((i + 1) / students.length) * 80),
        );
        await onProgress({
          percentage: pct,
          processedRows: i + 1,
          totalRows: students.length,
          stage: `Generated report card ${i + 1}/${students.length}`,
        });
        await yieldEventLoop();
      }
    });

    return `${classEntity.name} Report Cards (${students.length} students)`;
  }

  private async buildFeeReceiptPdf(
    feeId: string,
    schoolId: string,
    filePath: string,
  ): Promise<string> {
    const fee = await this.prisma.fee.findUnique({
      where: { id: feeId },
      include: {
        student: {
          include: {
            user: { select: { firstName: true, lastName: true, email: true } },
            class: { select: { name: true } },
            section: { select: { name: true } },
            school: true,
          },
        },
      },
    });

    if (!fee || fee.student.schoolId !== schoolId) {
      throw new NotFoundException('Fee record not found in school');
    }

    const receiptNo = `REC-${fee.id.slice(-6).toUpperCase()}`;
    const studentName = `${fee.student.user.firstName} ${fee.student.user.lastName}`;

    await this.renderPdfToFile(filePath, (doc) => {
      doc
        .fontSize(20)
        .fillColor('#1e293b')
        .text(fee.student.school?.name || 'School ERP', { align: 'center' });
      doc
        .fontSize(12)
        .fillColor('#4f46e5')
        .text('OFFICIAL FEE PAYMENT RECEIPT', { align: 'center' });
      doc.moveDown(1);

      doc.fontSize(11).fillColor('#0f172a');
      doc.text(`Receipt No: ${receiptNo}`);
      doc.text(`Student Name: ${studentName}`);
      doc.text(`Roll No: ${fee.student.rollNumber}`);
      doc.text(
        `Class: ${fee.student.class?.name || 'N/A'}${fee.student.section?.name ? ` - ${fee.student.section.name}` : ''}`,
      );
      doc.text(`Status: ${fee.status}`);
      doc.text(`Due Date: ${new Date(fee.dueDate).toLocaleDateString('en-IN')}`);
      doc.text(`Issued On: ${new Date().toLocaleDateString('en-IN')}`);
      doc.moveDown(1);

      doc
        .fontSize(14)
        .fillColor('#047857')
        .text(`Total Amount: INR ${Number(fee.amount).toLocaleString('en-IN')}`);
    });

    return `Fee Receipt ${receiptNo} (${studentName})`;
  }

  private async buildStudentIdCardPdf(
    studentId: string,
    schoolId: string,
    filePath: string,
  ): Promise<string> {
    if (this.examFormsService) {
      const cardData = await this.examFormsService.buildCr80IdCardData(
        studentId,
        schoolId,
      );
      await renderCr80IdCardsPdfToFile([cardData], filePath);
      return `CR80 ID Card (${cardData.studentName})`;
    }

    const student = await this.prisma.student.findUnique({
      where: { id: studentId },
      include: {
        user: { select: { firstName: true, lastName: true, phone: true } },
        class: { select: { name: true } },
        section: { select: { name: true } },
        school: true,
      },
    });

    if (!student || student.schoolId !== schoolId) {
      throw new NotFoundException('Student not found in school');
    }

    const studentName = `${student.user.firstName} ${student.user.lastName}`;
    await this.renderPdfToFile(filePath, (doc) => {
      doc.rect(48, 48, 280, 180).stroke('#4f46e5');
      doc
        .fontSize(13)
        .fillColor('#4f46e5')
        .text(student.school?.name || 'SCHOOL IDENTITY CARD', 62, 62, {
          width: 252,
          align: 'center',
        });
      doc.fontSize(11).fillColor('#0f172a');
      doc.text(`Name: ${studentName}`, 64, 96);
      doc.text(`Roll No: ${student.rollNumber}`, 64, 116);
      doc.text(
        `Class: ${student.class?.name || 'N/A'}${student.section?.name ? ` (${student.section.name})` : ''}`,
        64,
        136,
      );
      doc.text(`DOB: ${new Date(student.dob).toLocaleDateString('en-IN')}`, 64, 156);
      doc.text(`Contact: ${student.user.phone || student.school?.phone || 'N/A'}`, 64, 176);
      doc
        .fontSize(8)
        .fillColor('#64748b')
        .text(`School Code: ${student.school?.code || 'ERP'}`, 64, 204);
    });

    return `ID Card (${studentName})`;
  }
}
