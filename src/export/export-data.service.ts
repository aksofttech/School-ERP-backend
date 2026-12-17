import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { FeeStatus, Role } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AttendanceService } from '../attendance/attendance.service';
import { assertMaxDateRange, resolveDateInput } from './export.renderer';
import { ExportDataset, ExportFormat, ExportType } from './export.types';

export interface ExportRequester {
  userId: string;
  role: Role;
  schoolId?: string;
}

function escapeHtml(text: any): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function computeGrade(pct: number): string {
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
export class ExportDataService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly attendanceService: AttendanceService,
  ) {}

  async resolveSchoolId(requester: ExportRequester): Promise<string> {
    if (requester.schoolId) {
      return requester.schoolId;
    }
    if (requester.role === Role.SUPER_ADMIN) {
      const firstSchool = await this.prisma.school.findFirst({
        select: { id: true },
      });
      if (firstSchool) return firstSchool.id;
    }
    throw new ForbiddenException('User must be associated with a school');
  }

  private async assertStudentAccess(
    studentId: string,
    requester: ExportRequester,
  ): Promise<void> {
    if (requester.role !== Role.STUDENT && requester.role !== Role.PARENT) {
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
    if (requester.role === Role.STUDENT && student.userId !== requester.userId) {
      throw new ForbiddenException('Access denied to another student report');
    }
    if (
      requester.role === Role.PARENT &&
      !student.parents.some((p) => p.userId === requester.userId)
    ) {
      throw new ForbiddenException('Access denied to unlinked student report');
    }
  }

  async buildDataset(
    type: ExportType,
    query: Record<string, any>,
    requester: ExportRequester,
    format: ExportFormat,
  ): Promise<ExportDataset> {
    const schoolId = await this.resolveSchoolId(requester);

    switch (type) {
      case 'student-attendance':
        return this.buildStudentAttendanceDataset(schoolId, query);
      case 'teacher-attendance':
        return this.buildTeacherAttendanceDataset(schoolId, query, requester);
      case 'fee-receipt':
        return this.buildFeeReceiptDataset(schoolId, query, requester);
      case 'fee-defaulters':
        return this.buildFeeDefaultersDataset(schoolId, query);
      case 'fee-collection':
        return this.buildFeeCollectionDataset(schoolId, query);
      case 'payroll':
        return this.buildPayrollDataset(schoolId, query, format);
      case 'report-card':
        return this.buildReportCardDataset(schoolId, query, requester);
      case 'class-report-cards':
        return this.buildClassReportCardsDataset(schoolId, query);
      case 'admit-card':
        return this.buildAdmitCardDataset(schoolId, query, requester);
      case 'timetable':
        return this.buildTimetableDataset(schoolId, query);
      case 'students':
        return this.buildStudentsDirectoryDataset(schoolId, query);
      case 'teachers':
        return this.buildTeachersDirectoryDataset(schoolId);
      case 'staff':
        return this.buildStaffDirectoryDataset(schoolId, query);
      case 'transport':
        return this.buildTransportDataset(schoolId, query);
      case 'library':
        return this.buildLibraryDataset();
      default:
        throw new BadRequestException(`Unsupported export type: ${type}`);
    }
  }

  private async buildStudentAttendanceDataset(
    schoolId: string,
    query: Record<string, any>,
  ): Promise<ExportDataset> {
    const startInput = query.startDate || query.start || query.date;
    const endInput = query.endDate || query.end || query.date;

    const { start, end } = assertMaxDateRange(startInput, endInput);
    const effectiveEnd = end ? new Date(end) : new Date();
    effectiveEnd.setUTCHours(23, 59, 59, 999);
    const effectiveStart =
      start ||
      new Date(
        Date.UTC(
          effectiveEnd.getUTCFullYear(),
          effectiveEnd.getUTCMonth(),
          effectiveEnd.getUTCDate() - 30,
        ),
      );

    assertMaxDateRange(effectiveStart, effectiveEnd);

    const records = await this.prisma.attendance.findMany({
      where: {
        date: { gte: effectiveStart, lte: effectiveEnd },
        ...(query.studentId ? { studentId: query.studentId } : {}),
        student: {
          schoolId,
          ...(query.classId ? { classId: query.classId } : {}),
          ...(query.sectionId ? { sectionId: query.sectionId } : {}),
        },
      },
      include: {
        student: {
          select: {
            rollNumber: true,
            user: { select: { firstName: true, lastName: true } },
            class: { select: { name: true } },
            section: { select: { name: true } },
          },
        },
      },
      orderBy: [{ date: 'desc' }, { student: { rollNumber: 'asc' } }],
    });

    const classEntity = query.classId
      ? await this.prisma.class.findUnique({
          where: { id: query.classId },
          select: { name: true },
        })
      : null;

    const classLabel = classEntity?.name ? ` — ${classEntity.name}` : ' (All Classes)';

    return {
      title: `Student Attendance Report${classLabel}`,
      subtitle: `Period: ${effectiveStart.toISOString().slice(0, 10)} to ${effectiveEnd.toISOString().slice(0, 10)}`,
      sheetName: 'Student Attendance',
      fileNameBase: classEntity?.name
        ? `student-attendance-${classEntity.name.replace(/\s+/g, '-').toLowerCase()}`
        : 'student-attendance-report',
      columns: [
        { header: 'Date', key: 'date', width: 14, type: 'date', numFmt: 'dd-mm-yyyy' },
        { header: 'Roll No', key: 'rollNumber', width: 12 },
        { header: 'Student Name', key: 'studentName', width: 24 },
        { header: 'Class', key: 'className', width: 14 },
        { header: 'Section', key: 'sectionName', width: 12 },
        { header: 'Status', key: 'status', width: 14 },
      ],
      rows: records.map((r) => ({
        date: r.date,
        rollNumber: r.student.rollNumber,
        studentName: `${r.student.user.firstName} ${r.student.user.lastName}`.trim(),
        className: r.student.class?.name || 'N/A',
        sectionName: r.student.section?.name || '—',
        status: r.status,
      })),
    };
  }

  private async buildTeacherAttendanceDataset(
    schoolId: string,
    query: Record<string, any>,
    requester: ExportRequester,
  ): Promise<ExportDataset> {
    assertMaxDateRange(
      query.startDate || query.start,
      query.endDate || query.end,
    );

    const report = await this.attendanceService.getTeacherAttendance(
      {
        date: query.date,
        startDate: query.startDate || query.start,
        endDate: query.endDate || query.end,
        month: query.month,
        teacherId: query.teacherId,
      },
      requester,
    );

    // If a single daily date was passed and records exist, export day logs;
    // for monthly/range reports or when looking at summary, include summary rows if daily is empty.
    const useDailyLogs = Boolean(query.date && report.records.length > 0);

    if (useDailyLogs) {
      return {
        title: `Staff Daily Attendance (${report.date})`,
        subtitle: `School Attendance Sheet · Present: ${report.summary.present}/${report.summary.totalTeachers}`,
        sheetName: 'Staff Attendance',
        fileNameBase: `teacher-attendance-${report.date}`,
        columns: [
          { header: 'Date', key: 'date', width: 14, type: 'date', numFmt: 'dd-mm-yyyy' },
          { header: 'Staff ID', key: 'employeeId', width: 14 },
          { header: 'Teacher Name', key: 'name', width: 24 },
          { header: 'Qualification', key: 'designation', width: 18 },
          { header: 'Status', key: 'status', width: 14 },
        ],
        rows: report.records.map((r) => ({
          date: resolveDateInput(r.date) || new Date(),
          employeeId: r.employeeId,
          name: r.name,
          designation: r.designation,
          status: r.status,
        })),
      };
    }

    return {
      title: 'Teacher & Staff Attendance Summary',
      subtitle: `Period: ${report.startDate} to ${report.endDate} · Rate: ${report.summary.attendanceRate}%`,
      sheetName: 'Staff Attendance Summary',
      fileNameBase: `teacher-attendance-summary-${report.startDate}`,
      columns: [
        { header: 'Staff ID', key: 'employeeId', width: 14 },
        { header: 'Teacher Name', key: 'name', width: 24 },
        { header: 'Qualification', key: 'designation', width: 18 },
        { header: 'Total Days', key: 'totalDays', width: 12, type: 'number' },
        { header: 'Present', key: 'present', width: 10, type: 'number' },
        { header: 'Absent', key: 'absent', width: 10, type: 'number' },
        { header: 'Late', key: 'late', width: 10, type: 'number' },
        { header: 'Leaves (A+E)', key: 'leaves', width: 12, type: 'number' },
        { header: 'Attendance %', key: 'attendanceRate', width: 14, type: 'number' },
      ],
      rows: report.byTeacher,
    };
  }

  private async buildFeeReceiptDataset(
    schoolId: string,
    query: Record<string, any>,
    requester: ExportRequester,
  ): Promise<ExportDataset> {
    if (!query.feeId) {
      throw new BadRequestException('feeId is required to export a fee receipt');
    }
    const fee = await this.prisma.fee.findUnique({
      where: { id: query.feeId },
      include: {
        student: {
          include: {
            user: { select: { firstName: true, lastName: true, email: true, phone: true } },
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
    await this.assertStudentAccess(fee.studentId, requester);

    const receiptNo = `REC-${fee.id.slice(-6).toUpperCase()}`;
    const studentName = `${fee.student.user.firstName} ${fee.student.user.lastName}`.trim();
    const classLabel = `${fee.student.class?.name || 'N/A'}${fee.student.section?.name ? ` - ${fee.student.section.name}` : ''}`;

    return {
      title: `Fee Receipt ${receiptNo}`,
      subtitle: `${fee.student.school?.name || 'School ERP'} · Official Payment Receipt`,
      sheetName: 'Fee Receipt',
      fileNameBase: `fee-receipt-${receiptNo}`,
      columns: [
        { header: 'Receipt No', key: 'receiptNo', width: 16 },
        { header: 'Student Name', key: 'studentName', width: 24 },
        { header: 'Roll No', key: 'rollNumber', width: 12 },
        { header: 'Class', key: 'classLabel', width: 16 },
        { header: 'Amount', key: 'amount', width: 14, type: 'currency' },
        { header: 'Status', key: 'status', width: 12 },
        { header: 'Due Date', key: 'dueDate', width: 14, type: 'date' },
      ],
      rows: [
        {
          receiptNo,
          studentName,
          rollNumber: fee.student.rollNumber,
          classLabel,
          amount: fee.amount,
          status: fee.status,
          dueDate: fee.dueDate,
        },
      ],
      customPdfDraw: (doc) => {
        doc
          .font('Helvetica-Bold')
          .fontSize(20)
          .fillColor('#0F172A')
          .text(fee.student.school?.name || 'School ERP Institution', { align: 'center' });
        doc
          .font('Helvetica')
          .fontSize(10)
          .fillColor('#64748B')
          .text(fee.student.school?.address || '', { align: 'center' });
        doc.moveDown(0.5);
        doc
          .font('Helvetica-Bold')
          .fontSize(13)
          .fillColor('#4F46E5')
          .text('OFFICIAL FEE PAYMENT RECEIPT', { align: 'center' });
        doc.moveDown(1.2);

        const rows = [
          ['Receipt No', receiptNo],
          ['Student Name', studentName],
          ['Roll Number', fee.student.rollNumber],
          ['Class & Section', classLabel],
          ['Status', fee.status],
          ['Due Date', new Date(fee.dueDate).toLocaleDateString('en-GB')],
          ['Issued Date', new Date().toLocaleDateString('en-GB')],
        ];
        doc.font('Helvetica').fontSize(11).fillColor('#0F172A');
        for (const [label, val] of rows) {
          doc.font('Helvetica-Bold').text(`${label}: `, { continued: true });
          doc.font('Helvetica').text(String(val));
          doc.moveDown(0.35);
        }

        doc.moveDown(1);
        doc
          .font('Helvetica-Bold')
          .fontSize(15)
          .fillColor('#047857')
          .text(`Total Fee Amount: INR ${Number(fee.amount).toLocaleString('en-IN')}`);
        doc.moveDown(2);
        doc
          .font('Helvetica')
          .fontSize(9)
          .fillColor('#64748B')
          .text('This is a computer-generated official receipt from EduCore School ERP.');
      },
    };
  }

  private async buildFeeDefaultersDataset(
    schoolId: string,
    query: Record<string, any>,
  ): Promise<ExportDataset> {
    const fees = await this.prisma.fee.findMany({
      where: {
        status: { in: [FeeStatus.PENDING, FeeStatus.OVERDUE] },
        student: {
          schoolId,
          ...(query.classId ? { classId: query.classId } : {}),
        },
      },
      include: {
        student: {
          select: {
            rollNumber: true,
            user: { select: { firstName: true, lastName: true, phone: true } },
            class: { select: { name: true } },
            section: { select: { name: true } },
            parents: {
              select: {
                user: { select: { firstName: true, lastName: true, phone: true } },
              },
            },
          },
        },
      },
      orderBy: [{ student: { class: { name: 'asc' } } }, { dueDate: 'asc' }],
    });

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    return {
      title: 'Fee Defaulters List',
      subtitle: 'Pending and overdue fee balances by class',
      sheetName: 'Fee Defaulters',
      fileNameBase: 'fee-defaulters-report',
      columns: [
        { header: 'Roll No', key: 'rollNumber', width: 12 },
        { header: 'Student Name', key: 'studentName', width: 22 },
        { header: 'Class', key: 'className', width: 14 },
        { header: 'Parent Contact', key: 'parentContact', width: 22 },
        { header: 'Due Date', key: 'dueDate', width: 14, type: 'date' },
        { header: 'Amount Due', key: 'amount', width: 14, type: 'currency' },
        { header: 'Status', key: 'status', width: 12 },
      ],
      rows: fees.map((fee) => {
        const primaryParent = fee.student.parents?.[0];
        const parentName = primaryParent
          ? `${primaryParent.user.firstName} ${primaryParent.user.lastName}`.trim()
          : '';
        const phone = primaryParent?.user.phone || fee.student.user.phone || 'N/A';
        const effectiveStatus =
          fee.dueDate < today ? FeeStatus.OVERDUE : FeeStatus.PENDING;

        return {
          rollNumber: fee.student.rollNumber,
          studentName: `${fee.student.user.firstName} ${fee.student.user.lastName}`.trim(),
          className: `${fee.student.class?.name || 'N/A'}${fee.student.section?.name ? ` - ${fee.student.section.name}` : ''}`,
          parentContact: parentName ? `${parentName} (${phone})` : phone,
          dueDate: fee.dueDate,
          amount: fee.amount,
          status: effectiveStatus,
        };
      }),
    };
  }

  private async buildFeeCollectionDataset(
    schoolId: string,
    query: Record<string, any>,
  ): Promise<ExportDataset> {
    const startInput = query.startDate || query.start;
    const endInput = query.endDate || query.end;
    const { start, end } = assertMaxDateRange(startInput, endInput);

    const dateFilter: any = {};
    if (start) dateFilter.gte = start;
    if (end) {
      const endOfDay = new Date(end);
      endOfDay.setUTCHours(23, 59, 59, 999);
      dateFilter.lte = endOfDay;
    }

    const fees = await this.prisma.fee.findMany({
      where: {
        ...(query.status && query.status !== 'ALL'
          ? { status: query.status.toUpperCase() as FeeStatus }
          : {}),
        ...(start || end ? { updatedAt: dateFilter } : {}),
        student: {
          schoolId,
          ...(query.classId ? { classId: query.classId } : {}),
        },
      },
      include: {
        student: {
          select: {
            rollNumber: true,
            user: { select: { firstName: true, lastName: true } },
            class: { select: { name: true } },
            section: { select: { name: true } },
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });

    const totalAmount = fees.reduce((acc, f) => acc + Number(f.amount || 0), 0);

    return {
      title: 'Fee Collection Register',
      subtitle: `Total Entries: ${fees.length} · Total Amount: INR ${totalAmount.toLocaleString('en-IN')}`,
      sheetName: 'Fee Collection',
      fileNameBase: 'fee-collection-report',
      columns: [
        { header: 'Receipt Ref', key: 'receiptRef', width: 14 },
        { header: 'Student Name', key: 'studentName', width: 22 },
        { header: 'Roll No', key: 'rollNumber', width: 12 },
        { header: 'Class', key: 'className', width: 14 },
        { header: 'Amount', key: 'amount', width: 14, type: 'currency' },
        { header: 'Status', key: 'status', width: 12 },
        { header: 'Due Date', key: 'dueDate', width: 14, type: 'date' },
        { header: 'Last Updated', key: 'updatedAt', width: 14, type: 'date' },
      ],
      rows: fees.map((f) => ({
        receiptRef: `REC-${f.id.slice(-6).toUpperCase()}`,
        studentName: `${f.student.user.firstName} ${f.student.user.lastName}`.trim(),
        rollNumber: f.student.rollNumber,
        className: `${f.student.class?.name || 'N/A'}${f.student.section?.name ? ` - ${f.student.section.name}` : ''}`,
        amount: f.amount,
        status: f.status,
        dueDate: f.dueDate,
        updatedAt: f.updatedAt,
      })),
    };
  }

  private async buildPayrollDataset(
    schoolId: string,
    query: Record<string, any>,
    format: ExportFormat,
  ): Promise<ExportDataset> {
    if (query.paymentId && format === 'pdf') {
      const payment = await this.prisma.staffPayment.findUnique({
        where: { id: query.paymentId },
        include: {
          staff: { select: { firstName: true, lastName: true, email: true, role: true } },
          school: { select: { name: true, address: true } },
        },
      });
      if (!payment || payment.schoolId !== schoolId) {
        throw new NotFoundException('Salary slip not found');
      }
      const staffName = `${payment.staff.firstName} ${payment.staff.lastName}`.trim();
      return {
        title: `Salary Slip - ${staffName} (${payment.month})`,
        subtitle: payment.school?.name || 'School ERP',
        sheetName: 'Salary Slip',
        fileNameBase: `salary-slip-${payment.month.replace(/\s+/g, '-').toLowerCase()}`,
        columns: [
          { header: 'Staff Name', key: 'staffName', width: 22 },
          { header: 'Month', key: 'month', width: 16 },
          { header: 'Basic', key: 'basicSalary', width: 14, type: 'currency' },
          { header: 'Allowances', key: 'allowances', width: 14, type: 'currency' },
          { header: 'Deductions', key: 'deductions', width: 14, type: 'currency' },
          { header: 'Net Salary', key: 'netSalary', width: 14, type: 'currency' },
          { header: 'Status', key: 'status', width: 12 },
        ],
        rows: [
          {
            staffName,
            month: payment.month,
            basicSalary: payment.basicSalary,
            allowances: payment.allowances,
            deductions: payment.deductions,
            netSalary: payment.netSalary,
            status: payment.status,
          },
        ],
        customPdfDraw: (doc) => {
          doc.font('Helvetica-Bold').fontSize(18).fillColor('#0F172A').text(payment.school?.name || 'School ERP', { align: 'center' });
          doc.font('Helvetica-Bold').fontSize(12).fillColor('#4F46E5').text(`STAFF SALARY SLIP — ${payment.month.toUpperCase()}`, { align: 'center' });
          doc.moveDown(1.2);
          const pairs = [
            ['Employee Name', staffName],
            ['Role', payment.staff.role],
            ['Email', payment.staff.email],
            ['Payment Method', payment.paymentMethod],
            ['Transaction ID', payment.transactionId || 'N/A'],
            ['Basic Salary', `INR ${payment.basicSalary.toLocaleString('en-IN')}`],
            ['Allowances (+)', `INR ${payment.allowances.toLocaleString('en-IN')}`],
            ['Deductions (-)', `INR ${payment.deductions.toLocaleString('en-IN')}`],
            ['Status', payment.status],
            ['Payment Date', payment.paymentDate ? new Date(payment.paymentDate).toLocaleDateString('en-GB') : 'Pending'],
          ];
          doc.fontSize(11).fillColor('#0F172A');
          for (const [k, v] of pairs) {
            doc.font('Helvetica-Bold').text(`${k}: `, { continued: true });
            doc.font('Helvetica').text(String(v));
            doc.moveDown(0.35);
          }
          doc.moveDown(0.8);
          doc.font('Helvetica-Bold').fontSize(14).fillColor('#047857').text(`Net Payable: INR ${payment.netSalary.toLocaleString('en-IN')}`);
        },
      };
    }

    const payments = await this.prisma.staffPayment.findMany({
      where: {
        schoolId,
        ...(query.month && query.month !== 'all' ? { month: query.month } : {}),
        ...(query.status && query.status !== 'all' ? { status: query.status.toUpperCase() } : {}),
      },
      include: {
        staff: { select: { firstName: true, lastName: true, email: true, role: true } },
      },
      orderBy: [{ month: 'desc' }, { createdAt: 'desc' }],
    });

    return {
      title: 'Staff Payroll Register',
      subtitle: query.month && query.month !== 'all' ? `Payroll Month: ${query.month}` : 'All Payroll Months',
      sheetName: 'Payroll Report',
      fileNameBase: 'staff-payroll-report',
      columns: [
        { header: 'Staff Name', key: 'staffName', width: 22 },
        { header: 'Role', key: 'role', width: 14 },
        { header: 'Month', key: 'month', width: 16 },
        { header: 'Basic Salary', key: 'basicSalary', width: 14, type: 'currency' },
        { header: 'Allowances', key: 'allowances', width: 14, type: 'currency' },
        { header: 'Deductions', key: 'deductions', width: 14, type: 'currency' },
        { header: 'Net Salary', key: 'netSalary', width: 14, type: 'currency' },
        { header: 'Method', key: 'paymentMethod', width: 15 },
        { header: 'Status', key: 'status', width: 12 },
        { header: 'Payment Date', key: 'paymentDate', width: 14, type: 'date' },
      ],
      rows: payments.map((p) => ({
        staffName: `${p.staff.firstName} ${p.staff.lastName}`.trim(),
        role: p.staff.role,
        month: p.month,
        basicSalary: p.basicSalary,
        allowances: p.allowances,
        deductions: p.deductions,
        netSalary: p.netSalary,
        paymentMethod: p.paymentMethod,
        status: p.status,
        paymentDate: p.paymentDate,
      })),
    };
  }

  private renderStudentReportCardHtml(school: any, student: any): string {
    const fullName = `${student.user?.firstName || ''} ${student.user?.lastName || ''}`.trim();
    const results = student.exams || [];
    let obtained = 0;
    let totalMax = 0;

    const rowsHtml = results
      .map((r: any) => {
        const max = Number(r.exam?.totalMarks || 100);
        const marks = Number(r.marks || 0);
        const pct = max > 0 ? (marks / max) * 100 : 0;
        obtained += marks;
        totalMax += max;
        return `<tr>
          <td>${escapeHtml(r.exam?.name || 'Exam')}</td>
          <td>${escapeHtml(r.exam?.type || 'TERM')}</td>
          <td>${marks}</td>
          <td>${max}</td>
          <td>${pct.toFixed(1)}%</td>
          <td><strong>${computeGrade(pct)}</strong></td>
        </tr>`;
      })
      .join('');

    const overallPct = totalMax > 0 ? (obtained / totalMax) * 100 : 0;

    return `
      <section class="report-card">
        <div class="header">
          <h1>${escapeHtml(school?.name || 'EduCore School ERP')}</h1>
          <p>${escapeHtml(school?.address || '')}</p>
          <span class="badge">OFFICIAL STUDENT REPORT CARD</span>
        </div>
        <div class="meta-grid">
          <div><strong>Student Name:</strong> ${escapeHtml(fullName)}</div>
          <div><strong>Roll No:</strong> ${escapeHtml(student.rollNumber)}</div>
          <div><strong>Class:</strong> ${escapeHtml(student.class?.name || 'N/A')}${student.section?.name ? ` - ${escapeHtml(student.section.name)}` : ''}</div>
          <div><strong>Issued On:</strong> ${escapeHtml(new Date().toLocaleDateString('en-GB'))}</div>
        </div>
        <table>
          <thead>
            <tr>
              <th>Examination</th>
              <th>Term / Type</th>
              <th>Marks Obtained</th>
              <th>Max Marks</th>
              <th>Percentage</th>
              <th>Grade</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml || '<tr><td colspan="6" class="empty">No exam results recorded yet.</td></tr>'}
          </tbody>
        </table>
        <div class="summary">
          <div><strong>Total Score:</strong> ${obtained} / ${totalMax}</div>
          <div><strong>Overall Percentage:</strong> ${overallPct.toFixed(2)}%</div>
          <div><strong>Final Grade:</strong> ${computeGrade(overallPct)}</div>
        </div>
      </section>
    `;
  }

  private wrapReportCardDocument(sectionsHtml: string): string {
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>
  body { font-family: Arial, Helvetica, sans-serif; color: #0f172a; margin: 0; padding: 0; }
  .report-card { page-break-after: always; padding: 12px 4px; }
  .report-card:last-child { page-break-after: auto; }
  .header { text-align: center; border-bottom: 2px solid #4f46e5; padding-bottom: 12px; margin-bottom: 18px; }
  .header h1 { margin: 0 0 4px; font-size: 22px; }
  .header p { margin: 0 0 8px; font-size: 12px; color: #64748b; }
  .badge { display: inline-block; background: #eef2ff; color: #4f46e5; font-weight: bold; font-size: 11px; padding: 4px 12px; border-radius: 999px; }
  .meta-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 18px; background: #f8fafc; padding: 12px; border-radius: 8px; font-size: 13px; margin-bottom: 18px; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; margin-bottom: 16px; }
  th { background: #1e293b; color: #fff; text-align: left; padding: 8px 10px; }
  td { border-bottom: 1px solid #e2e8f0; padding: 8px 10px; }
  .empty { text-align: center; color: #64748b; }
  .summary { display: flex; justify-content: space-between; background: #ecfdf5; border: 1px solid #a7f3d0; padding: 12px 16px; border-radius: 8px; font-size: 14px; color: #065f46; }
</style>
</head>
<body>${sectionsHtml}</body>
</html>`;
  }

  private async buildReportCardDataset(
    schoolId: string,
    query: Record<string, any>,
    requester: ExportRequester,
  ): Promise<ExportDataset> {
    if (!query.studentId) {
      throw new BadRequestException('studentId is required for student report card export');
    }
    await this.assertStudentAccess(query.studentId, requester);

    const student = await this.prisma.student.findUnique({
      where: { id: query.studentId },
      include: {
        user: { select: { firstName: true, lastName: true } },
        class: { select: { name: true } },
        section: { select: { name: true } },
        school: true,
        exams: {
          where: query.examId ? { examId: query.examId } : undefined,
          include: { exam: true },
        },
      },
    });
    if (!student || student.schoolId !== schoolId) {
      throw new NotFoundException('Student not found in school');
    }

    const fullName = `${student.user.firstName} ${student.user.lastName}`.trim();
    const rows = (student.exams || []).map((r) => {
      const maxMarks = r.exam?.totalMarks || 100;
      const pct = maxMarks > 0 ? Number(((r.marks / maxMarks) * 100).toFixed(1)) : 0;
      return {
        examName: r.exam?.name || 'Exam',
        examType: r.exam?.type || 'TERM',
        marks: r.marks,
        totalMarks: maxMarks,
        percentage: `${pct}%`,
        grade: computeGrade(pct),
      };
    });

    return {
      title: `Report Card - ${fullName}`,
      subtitle: `${student.school?.name || 'School ERP'} · Roll No: ${student.rollNumber} · Class: ${student.class?.name || 'N/A'}`,
      sheetName: 'Report Card',
      fileNameBase: `report-card-${student.rollNumber}`,
      columns: [
        { header: 'Exam', key: 'examName', width: 22 },
        { header: 'Term', key: 'examType', width: 14 },
        { header: 'Marks', key: 'marks', width: 12, type: 'number' },
        { header: 'Max Marks', key: 'totalMarks', width: 12, type: 'number' },
        { header: 'Percentage', key: 'percentage', width: 14 },
        { header: 'Grade', key: 'grade', width: 10 },
      ],
      rows,
    };
  }

  private async buildClassReportCardsDataset(
    schoolId: string,
    query: Record<string, any>,
  ): Promise<ExportDataset> {
    if (!query.classId) {
      throw new BadRequestException('classId is required to export class report cards');
    }

    const classEntity = await this.prisma.class.findUnique({
      where: { id: query.classId },
      include: { school: true },
    });
    if (!classEntity || classEntity.schoolId !== schoolId) {
      throw new NotFoundException('Class not found in school');
    }

    const students = await this.prisma.student.findMany({
      where: { classId: query.classId, schoolId },
      orderBy: { rollNumber: 'asc' },
      include: {
        user: { select: { firstName: true, lastName: true } },
        class: { select: { name: true } },
        section: { select: { name: true } },
        exams: {
          where: query.examId ? { examId: query.examId } : undefined,
          include: { exam: true },
        },
      },
    });

    if (students.length === 0) {
      throw new BadRequestException('No students found in the selected class');
    }

    const sectionsHtml = students
      .map((s) => this.renderStudentReportCardHtml(classEntity.school, s))
      .join('\n');

    const summaryRows = students.map((s) => {
      const obtained = (s.exams || []).reduce((acc, r) => acc + r.marks, 0);
      const max = (s.exams || []).reduce((acc, r) => acc + (r.exam?.totalMarks || 100), 0);
      const pct = max > 0 ? Number(((obtained / max) * 100).toFixed(2)) : 0;
      return {
        rollNumber: s.rollNumber,
        studentName: `${s.user.firstName} ${s.user.lastName}`.trim(),
        className: `${s.class?.name || ''}${s.section?.name ? ` - ${s.section.name}` : ''}`,
        obtained,
        totalMax: max,
        percentage: `${pct}%`,
        grade: computeGrade(pct),
      };
    });

    return {
      title: `${classEntity.name} Report Cards`,
      subtitle: `${classEntity.school?.name || 'School ERP'} · ${students.length} students`,
      sheetName: 'Report Cards Summary',
      fileNameBase: `class-report-cards-${classEntity.name.replace(/\s+/g, '-').toLowerCase()}`,
      forceAsync: true,
      htmlContent: this.wrapReportCardDocument(sectionsHtml),
      columns: [
        { header: 'Roll No', key: 'rollNumber', width: 12 },
        { header: 'Student Name', key: 'studentName', width: 24 },
        { header: 'Class', key: 'className', width: 14 },
        { header: 'Obtained', key: 'obtained', width: 12, type: 'number' },
        { header: 'Max Marks', key: 'totalMax', width: 12, type: 'number' },
        { header: 'Percentage', key: 'percentage', width: 14 },
        { header: 'Grade', key: 'grade', width: 10 },
      ],
      rows: summaryRows,
    };
  }

  private async buildAdmitCardDataset(
    schoolId: string,
    query: Record<string, any>,
    requester: ExportRequester,
  ): Promise<ExportDataset> {
    if (query.studentId) {
      await this.assertStudentAccess(query.studentId, requester);
    }

    const students = await this.prisma.student.findMany({
      where: {
        schoolId,
        ...(query.studentId ? { id: query.studentId } : {}),
        ...(query.classId ? { classId: query.classId } : {}),
      },
      include: {
        user: { select: { firstName: true, lastName: true } },
        class: { select: { name: true } },
        section: { select: { name: true } },
        school: true,
      },
      orderBy: { rollNumber: 'asc' },
      take: 250,
    });

    if (students.length === 0) {
      throw new NotFoundException('No students found for admit card generation');
    }

    const classIds = Array.from(new Set(students.map((s) => s.classId)));
    const exams = await this.prisma.exam.findMany({
      where: {
        classId: { in: classIds },
        ...(query.examId ? { id: query.examId } : {}),
      },
      orderBy: { date: 'asc' },
    });

    const rows = exams.map((exam) => ({
      examName: exam.name,
      examType: exam.type,
      examDate: exam.date,
      totalMarks: exam.totalMarks,
      passingMarks: exam.passingMarks,
    }));

    return {
      title:
        students.length === 1
          ? `Admit Card - ${students[0].user.firstName} ${students[0].user.lastName}`
          : 'Examination Admit Cards',
      subtitle: `${students[0].school?.name || 'School ERP'} · Students: ${students.length}`,
      sheetName: 'Exam Admit Card',
      fileNameBase:
        students.length === 1
          ? `admit-card-${students[0].rollNumber}`
          : 'class-admit-cards',
      columns: [
        { header: 'Exam Name', key: 'examName', width: 24 },
        { header: 'Type', key: 'examType', width: 14 },
        { header: 'Exam Date', key: 'examDate', width: 14, type: 'date' },
        { header: 'Total Marks', key: 'totalMarks', width: 12, type: 'number' },
        { header: 'Passing Marks', key: 'passingMarks', width: 14, type: 'number' },
      ],
      rows,
      customPdfDraw: (doc) => {
        students.forEach((student, idx) => {
          if (idx > 0) doc.addPage();
          const studentName = `${student.user.firstName} ${student.user.lastName}`.trim();
          const classLabel = `${student.class?.name || 'N/A'}${student.section?.name ? ` - ${student.section.name}` : ''}`;

          doc
            .font('Helvetica-Bold')
            .fontSize(18)
            .fillColor('#0F172A')
            .text(student.school?.name || 'School ERP', { align: 'center' });
          doc
            .font('Helvetica-Bold')
            .fontSize(13)
            .fillColor('#4F46E5')
            .text('EXAMINATION ADMIT CARD', { align: 'center' });
          doc.moveDown(1);

          doc.font('Helvetica').fontSize(11).fillColor('#0F172A');
          doc.text(`Student Name: ${studentName}`);
          doc.text(`Roll Number: ${student.rollNumber}`);
          doc.text(`Class & Section: ${classLabel}`);
          doc.text(`Issued On: ${new Date().toLocaleDateString('en-GB')}`);
          doc.moveDown(1);

          doc.font('Helvetica-Bold').fontSize(12).text('Examination Schedule');
          doc.moveDown(0.4);
          const studentExams = exams.filter((e) => e.classId === student.classId);
          if (studentExams.length === 0) {
            doc.font('Helvetica').fontSize(10).fillColor('#64748B').text('No scheduled exams found for this class.');
          } else {
            doc.font('Helvetica').fontSize(10).fillColor('#0F172A');
            studentExams.forEach((ex, i) => {
              doc.text(
                `${i + 1}. ${ex.name} (${ex.type}) — ${new Date(ex.date).toLocaleDateString('en-GB')} · Max Marks: ${ex.totalMarks}`,
              );
              doc.moveDown(0.25);
            });
          }

          doc.moveDown(2);
          doc
            .font('Helvetica')
            .fontSize(9)
            .fillColor('#64748B')
            .text('Controller of Examinations / Principal Signature', { align: 'right' });
        });
      },
    };
  }

  private async buildTimetableDataset(
    schoolId: string,
    query: Record<string, any>,
  ): Promise<ExportDataset> {
    const entries = await this.prisma.timetable.findMany({
      where: {
        class: { schoolId },
        ...(query.classId ? { classId: query.classId } : {}),
        ...(query.teacherId ? { teacherId: query.teacherId } : {}),
      },
      include: {
        class: { select: { name: true } },
        subject: { select: { name: true, code: true } },
        teacher: {
          select: {
            user: { select: { firstName: true, lastName: true } },
          },
        },
      },
      orderBy: [{ day: 'asc' }, { startTime: 'asc' }],
    });

    return {
      title: 'Class & Weekly Timetable',
      subtitle: `Total Scheduled Periods: ${entries.length}`,
      sheetName: 'Timetable',
      fileNameBase: 'class-timetable',
      columns: [
        { header: 'Day', key: 'day', width: 14 },
        { header: 'Start Time', key: 'startTime', width: 12 },
        { header: 'End Time', key: 'endTime', width: 12 },
        { header: 'Class', key: 'className', width: 14 },
        { header: 'Subject', key: 'subjectName', width: 20 },
        { header: 'Teacher', key: 'teacherName', width: 22 },
        { header: 'Room', key: 'room', width: 12 },
      ],
      rows: entries.map((e) => ({
        day: e.day,
        startTime: e.startTime,
        endTime: e.endTime,
        className: e.class?.name || 'N/A',
        subjectName: e.subject?.name ? `${e.subject.name} (${e.subject.code})` : 'N/A',
        teacherName: e.teacher?.user
          ? `${e.teacher.user.firstName} ${e.teacher.user.lastName}`.trim()
          : 'Unassigned',
        room: e.room || '—',
      })),
    };
  }

  private async buildStudentsDirectoryDataset(
    schoolId: string,
    query: Record<string, any>,
  ): Promise<ExportDataset> {
    const students = await this.prisma.student.findMany({
      where: {
        schoolId,
        ...(query.classId ? { classId: query.classId } : {}),
        ...(query.sectionId ? { sectionId: query.sectionId } : {}),
      },
      include: {
        user: {
          select: {
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
            isActive: true,
          },
        },
        class: { select: { name: true } },
        section: { select: { name: true } },
        parents: {
          select: {
            fatherName: true,
            motherName: true,
            address: true,
            user: {
              select: {
                firstName: true,
                lastName: true,
                email: true,
                phone: true,
              },
            },
          },
        },
      },
      orderBy: [{ class: { name: 'asc' } }, { rollNumber: 'asc' }],
    });

    return {
      title: 'Student Directory',
      subtitle: `Complete directory with parent contact details (${students.length} students)`,
      sheetName: 'Students Directory',
      fileNameBase: 'student-directory',
      columns: [
        { header: 'Roll No', key: 'rollNumber', width: 12 },
        { header: 'Student Name', key: 'studentName', width: 22 },
        { header: 'Class', key: 'className', width: 12 },
        { header: 'Section', key: 'sectionName', width: 10 },
        { header: 'Gender', key: 'gender', width: 10 },
        { header: 'DOB', key: 'dob', width: 14, type: 'date' },
        { header: 'Student Phone', key: 'phone', width: 15 },
        { header: 'Parent Name', key: 'parentName', width: 22 },
        { header: 'Parent Phone', key: 'parentPhone', width: 15 },
        { header: 'Parent Email', key: 'parentEmail', width: 24 },
        { header: 'Status', key: 'status', width: 10 },
      ],
      rows: students.map((s) => {
        const p = s.parents?.[0];
        const parentName = p
          ? p.fatherName || `${p.user.firstName} ${p.user.lastName}`.trim()
          : '—';
        return {
          rollNumber: s.rollNumber,
          studentName: `${s.user.firstName} ${s.user.lastName}`.trim(),
          className: s.class?.name || 'N/A',
          sectionName: s.section?.name || '—',
          gender: s.gender,
          dob: s.dob,
          phone: s.user.phone || '—',
          parentName,
          parentPhone: p?.user.phone || '—',
          parentEmail: p?.user.email || '—',
          status: s.user.isActive ? 'ACTIVE' : 'INACTIVE',
        };
      }),
    };
  }

  private async buildTeachersDirectoryDataset(
    schoolId: string,
  ): Promise<ExportDataset> {
    const teachers = await this.prisma.teacher.findMany({
      where: { schoolId },
      include: {
        user: {
          select: {
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
            isActive: true,
          },
        },
        subjects: { select: { name: true } },
      },
      orderBy: { user: { firstName: 'asc' } },
    });

    return {
      title: 'Teachers & Staff Directory',
      subtitle: `Active and archived faculty roster (${teachers.length} members)`,
      sheetName: 'Staff Directory',
      fileNameBase: 'staff-directory',
      columns: [
        { header: 'Staff ID', key: 'staffCode', width: 14 },
        { header: 'Full Name', key: 'fullName', width: 22 },
        { header: 'Email', key: 'email', width: 26 },
        { header: 'Phone', key: 'phone', width: 15 },
        { header: 'Qualification', key: 'qualification', width: 20 },
        { header: 'Experience (Yrs)', key: 'experience', width: 14, type: 'number' },
        { header: 'Subjects', key: 'subjects', width: 24 },
        { header: 'Status', key: 'status', width: 10 },
        { header: 'Joined Date', key: 'createdAt', width: 14, type: 'date' },
      ],
      rows: teachers.map((t) => ({
        staffCode: `TCH-${t.id.slice(0, 6).toUpperCase()}`,
        fullName: `${t.user.firstName} ${t.user.lastName}`.trim(),
        email: t.user.email,
        phone: t.user.phone || '—',
        qualification: t.qualification,
        experience: t.experience,
        subjects: t.subjects.map((sub) => sub.name).join(', ') || 'General',
        status: t.user.isActive ? 'ACTIVE' : 'INACTIVE',
        createdAt: t.createdAt,
      })),
    };
  }

  private async buildStaffDirectoryDataset(
    schoolId: string,
    query: Record<string, any>,
  ): Promise<ExportDataset> {
    const allowedStaffRoles: Role[] = [Role.TEACHER, Role.SCHOOL_ADMIN];
    const requestedRole = query.role
      ? (String(query.role).toUpperCase() as Role)
      : undefined;

    const roleWhere =
      requestedRole && allowedStaffRoles.includes(requestedRole)
        ? requestedRole
        : { in: allowedStaffRoles };

    const staffUsers = await this.prisma.user.findMany({
      where: {
        schoolId,
        role: roleWhere,
      },
      include: {
        teacher: {
          select: {
            qualification: true,
            experience: true,
          },
        },
      },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    });

    return {
      title: 'Staff & Teachers Directory',
      subtitle: `Teachers and School Staff (${staffUsers.length} members)`,
      sheetName: 'Staff Directory',
      fileNameBase: 'staff-directory',
      columns: [
        { header: 'Full Name', key: 'fullName', width: 24 },
        { header: 'Email', key: 'email', width: 26 },
        { header: 'Phone', key: 'phone', width: 15 },
        { header: 'Role', key: 'role', width: 16 },
        { header: 'Qualification', key: 'qualification', width: 20 },
        { header: 'Experience (Yrs)', key: 'experience', width: 14, type: 'number' },
        { header: 'Status', key: 'status', width: 12 },
        { header: 'Joined Date', key: 'createdAt', width: 14, type: 'date' },
      ],
      rows: staffUsers.map((u) => ({
        fullName: `${u.firstName} ${u.lastName}`.trim(),
        email: u.email,
        phone: u.phone || '—',
        role: u.role === Role.SCHOOL_ADMIN ? 'School Admin' : 'Teacher',
        qualification: u.teacher?.qualification || (u.role === Role.SCHOOL_ADMIN ? 'Administration' : '—'),
        experience: u.teacher?.experience ?? 0,
        status: u.isActive ? 'ACTIVE' : 'INACTIVE',
        createdAt: u.createdAt,
      })),
    };
  }

  private async buildTransportDataset(
    schoolId: string,
    query: Record<string, any>,
  ): Promise<ExportDataset> {
    const vehicles = await this.prisma.vehicle.findMany({
      where: {
        schoolId,
        ...(query.vehicleId ? { id: query.vehicleId } : {}),
      },
      orderBy: { number: 'asc' },
    });

    return {
      title: 'Transport Fleet & Route List',
      subtitle: `Registered school transport vehicles (${vehicles.length})`,
      sheetName: 'Transport List',
      fileNameBase: 'transport-route-list',
      columns: [
        { header: 'Vehicle Number', key: 'number', width: 18 },
        { header: 'Driver Name', key: 'driver', width: 22 },
        { header: 'Driver Phone', key: 'phone', width: 16 },
        { header: 'Vehicle Model', key: 'model', width: 20 },
        { header: 'Seating Capacity', key: 'capacity', width: 16, type: 'number' },
      ],
      rows: vehicles.map((v) => ({
        number: v.number,
        driver: v.driver,
        phone: v.phone || '—',
        model: v.model || 'School Bus',
        capacity: v.capacity ?? 0,
      })),
    };
  }

  private async buildLibraryDataset(): Promise<ExportDataset> {
    const books = await this.prisma.book.findMany({
      orderBy: { title: 'asc' },
    });

    return {
      title: 'Library Book Catalog Report',
      subtitle: `Total Book Titles: ${books.length}`,
      sheetName: 'Library Books',
      fileNameBase: 'library-books-report',
      columns: [
        { header: 'Title', key: 'title', width: 28 },
        { header: 'Author', key: 'author', width: 22 },
        { header: 'Category', key: 'category', width: 16 },
        { header: 'ISBN', key: 'isbn', width: 16 },
        { header: 'Publisher', key: 'publisher', width: 20 },
        { header: 'Quantity', key: 'quantity', width: 12, type: 'number' },
      ],
      rows: books.map((b) => ({
        title: b.title,
        author: b.author,
        category: b.category || 'General',
        isbn: b.isbn || '—',
        publisher: b.publisher || '—',
        quantity: b.quantity,
      })),
    };
  }
}
