import {
  Injectable,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AttendanceReportDto } from './dto/attendance-report.dto';
import { FeesReportDto } from './dto/fees-report.dto';
import { ExamsReportDto } from './dto/exams-report.dto';
import { normalizePagination } from '../common/utils/pagination.dto';
import { CACHE_TTL, RedisCacheService } from '../common/cache/redis-cache.service';
import { Role, AttendanceStatus, FeeStatus } from '@prisma/client';

@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: RedisCacheService,
  ) {}

  /**
   * Calculate fee status (overdue detection)
   */
  private calculateFeeStatus(dueDate: Date, status: FeeStatus): FeeStatus {
    if (status === FeeStatus.PAID) {
      return FeeStatus.PAID;
    }

    const now = new Date();
    now.setHours(0, 0, 0, 0);
    const due = new Date(dueDate);
    due.setHours(0, 0, 0, 0);

    if (due < now) {
      return FeeStatus.OVERDUE;
    }

    return FeeStatus.PENDING;
  }

  /**
   * Attendance Report
   * Aggregated queries with role-based access
   */
  async getAttendanceReport(
    attendanceReportDto: AttendanceReportDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    const { studentId, classId, sectionId, startDate, endDate } = attendanceReportDto;
    const { page, limit, skip } = normalizePagination(attendanceReportDto, 50);

    // Build where clause based on role
    const where: any = {};

    if (currentUser.role === Role.STUDENT) {
      // STUDENT can only view their own attendance
      const student = await this.prisma.student.findFirst({
        where: {
          userId: currentUser.userId,
        },
        select: { id: true },
      });

      if (!student) {
        throw new NotFoundException('Student profile not found');
      }

      where.studentId = student.id;
    } else if (currentUser.role === Role.PARENT) {
      // PARENT can view attendance for linked students
      const parent = await this.prisma.parent.findFirst({
        where: {
          userId: currentUser.userId,
        },
        select: {
          id: true,
          students: { select: { id: true } },
        },
      });

      if (!parent) {
        throw new NotFoundException('Parent profile not found');
      }

      const linkedStudentIds = parent.students.map((s) => s.id);

      if (linkedStudentIds.length === 0) {
        return {
          summary: {
            totalRecords: 0,
            present: 0,
            absent: 0,
            late: 0,
            attendancePercentage: '0.00%',
          },
          byStudent: [],
          details: [],
          data: [],
          meta: { page, limit, total: 0, totalPages: 0 },
        };
      }

      where.studentId = { in: linkedStudentIds };

      if (studentId && !linkedStudentIds.includes(studentId)) {
        throw new ForbiddenException(
          'Access denied. You can only view attendance for your linked students',
        );
      }
    } else if (
      currentUser.role === Role.SCHOOL_ADMIN ||
      currentUser.role === Role.TEACHER ||
      currentUser.role === Role.SUPER_ADMIN
    ) {
      if (currentUser.role !== Role.SUPER_ADMIN && !currentUser.schoolId) {
        throw new ForbiddenException('User must be associated with a school');
      }

      if (currentUser.schoolId) {
        where.student = {
          schoolId: currentUser.schoolId,
        };
      } else {
        where.student = {};
      }

      if (classId) {
        where.student.classId = classId;
      }

      if (sectionId) {
        where.student.sectionId = sectionId;
      }

      if (studentId) {
        where.studentId = studentId;
      }
    } else {
      throw new ForbiddenException('Access denied');
    }

    // Date range filter
    if (startDate || endDate) {
      where.date = {};
      if (startDate) {
        where.date.gte = new Date(startDate);
      }
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        where.date.lte = end;
      }
    }

    const cacheKey = `reports:attendance:${currentUser.userId}:${currentUser.schoolId || 'global'}:${JSON.stringify({ studentId, classId, sectionId, startDate, endDate, page, limit })}`;

    return this.cache.getOrSet(
      cacheKey,
      async () => {
        const [attendanceRecords, statusGroups, fullPeriodRows] = await Promise.all([
          this.prisma.attendance.findMany({
            where,
            skip,
            take: limit,
            select: {
              id: true,
              date: true,
              status: true,
              studentId: true,
              createdAt: true,
              student: {
                select: {
                  id: true,
                  rollNumber: true,
                  classId: true,
                  sectionId: true,
                  user: {
                    select: {
                      id: true,
                      firstName: true,
                      lastName: true,
                    },
                  },
                  class: {
                    select: {
                      id: true,
                      name: true,
                    },
                  },
                  section: {
                    select: {
                      id: true,
                      name: true,
                    },
                  },
                },
              },
            },
            orderBy: { date: 'desc' },
          }),
          this.prisma.attendance.groupBy({
            by: ['status'],
            where,
            _count: { _all: true },
          }),
          this.prisma.attendance.findMany({
            where,
            take: 2500,
            select: {
              status: true,
              studentId: true,
              student: {
                select: {
                  id: true,
                  rollNumber: true,
                  classId: true,
                  sectionId: true,
                  user: {
                    select: {
                      id: true,
                      firstName: true,
                      lastName: true,
                    },
                  },
                  class: { select: { id: true, name: true } },
                  section: { select: { id: true, name: true } },
                },
              },
            },
          }),
        ]);

        let present = 0;
        let absent = 0;
        let late = 0;
        let totalRecords = 0;
        for (const group of statusGroups) {
          const cnt = group._count._all;
          totalRecords += cnt;
          if (group.status === AttendanceStatus.PRESENT) present = cnt;
          else if (group.status === AttendanceStatus.ABSENT) absent = cnt;
          else if (group.status === AttendanceStatus.LATE) late = cnt;
        }
        const attendancePercentage =
          totalRecords > 0 ? ((present / totalRecords) * 100).toFixed(2) : '0.00';

        // Group full period rows by class for charts
        const classStatMap = new Map<
          string,
          {
            classId: string;
            className: string;
            total: number;
            present: number;
            absent: number;
            late: number;
          }
        >();
        for (const row of fullPeriodRows) {
          const clsId = row.student?.class?.id || row.student?.classId || 'unassigned';
          const clsName = row.student?.class?.name || 'Unassigned';
          if (!classStatMap.has(clsId)) {
            classStatMap.set(clsId, {
              classId: clsId,
              className: clsName,
              total: 0,
              present: 0,
              absent: 0,
              late: 0,
            });
          }
          const stat = classStatMap.get(clsId)!;
          stat.total += 1;
          if (row.status === AttendanceStatus.PRESENT) stat.present += 1;
          else if (row.status === AttendanceStatus.ABSENT) stat.absent += 1;
          else if (row.status === AttendanceStatus.LATE) stat.late += 1;
        }

        const byClass = Array.from(classStatMap.values())
          .map((c) => ({
            ...c,
            percentage: c.total > 0 ? Math.round((c.present / c.total) * 100) : 0,
          }))
          .sort((a, b) => a.className.localeCompare(b.className));

        // Group full period rows by student for complete breakdown
        const studentStats = fullPeriodRows.reduce(
          (acc, record) => {
            const stId = record.studentId;
            if (!acc[stId]) {
              acc[stId] = {
                student: record.student,
                total: 0,
                present: 0,
                absent: 0,
                late: 0,
              };
            }
            acc[stId].total++;
            if (record.status === AttendanceStatus.PRESENT)
              acc[stId].present++;
            if (record.status === AttendanceStatus.ABSENT) acc[stId].absent++;
            if (record.status === AttendanceStatus.LATE) acc[stId].late++;
            return acc;
          },
          {} as Record<string, any>,
        );

        const studentDetails = Object.values(studentStats).map((stat: any) => ({
          ...stat,
          attendancePercentage:
            stat.total > 0
              ? ((stat.present / stat.total) * 100).toFixed(2)
              : '0.00',
        }));

        return {
          summary: {
            totalRecords,
            present,
            absent,
            late,
            excused: 0,
            attendancePercentage: `${attendancePercentage}%`,
          },
          byClass,
          byStudent: studentDetails,
          details: attendanceRecords,
          data: attendanceRecords,
          meta: {
            page,
            limit,
            total: totalRecords,
            totalPages: Math.ceil(totalRecords / limit),
          },
        };
      },
      CACHE_TTL.DASHBOARD_SECONDS,
    );
  }

  /**
   * Fees Report
   * Aggregated queries with role-based access
   */
  async getFeesReport(
    feesReportDto: FeesReportDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    const { studentId, classId, status, startDate, endDate } = feesReportDto;
    const { page, limit, skip } = normalizePagination(feesReportDto, 50);

    // Build where clause based on role
    const where: any = {};

    if (currentUser.role === Role.STUDENT) {
      // STUDENT can only view their own fees
      const student = await this.prisma.student.findFirst({
        where: {
          userId: currentUser.userId,
        },
        select: { id: true },
      });

      if (!student) {
        throw new NotFoundException('Student profile not found');
      }

      where.studentId = student.id;
    } else if (currentUser.role === Role.PARENT) {
      // PARENT can view fees for linked students
      const parent = await this.prisma.parent.findFirst({
        where: {
          userId: currentUser.userId,
        },
        select: {
          id: true,
          students: { select: { id: true } },
        },
      });

      if (!parent) {
        throw new NotFoundException('Parent profile not found');
      }

      const linkedStudentIds = parent.students.map((s) => s.id);

      if (linkedStudentIds.length === 0) {
        return {
          summary: {
            totalFees: 0,
            paidFees: 0,
            pendingFees: 0,
            overdueFees: 0,
            totalAmount: '0.00',
            paidAmount: '0.00',
            pendingAmount: '0.00',
            overdueAmount: '0.00',
          },
          byStudent: [],
          details: [],
          data: [],
          meta: { page, limit, total: 0, totalPages: 0 },
        };
      }

      where.studentId = { in: linkedStudentIds };

      if (studentId && !linkedStudentIds.includes(studentId)) {
        throw new ForbiddenException(
          'Access denied. You can only view fees for your linked students',
        );
      }
    } else if (
      currentUser.role === Role.SCHOOL_ADMIN ||
      currentUser.role === Role.TEACHER
    ) {
      // SCHOOL_ADMIN/TEACHER can view fees in their school
      if (!currentUser.schoolId) {
        throw new ForbiddenException('User must be associated with a school');
      }

      where.student = {
        schoolId: currentUser.schoolId,
      };

      if (classId) {
        where.student.classId = classId;
      }

      if (studentId) {
        where.studentId = studentId;
      }
    } else {
      throw new ForbiddenException('Access denied');
    }

    // Status filter
    if (status) {
      where.status = status;
    }

    // Date range filter (based on dueDate)
    if (startDate || endDate) {
      where.dueDate = {};
      if (startDate) {
        where.dueDate.gte = new Date(startDate);
      }
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        where.dueDate.lte = end;
      }
    }

    const cacheKey = `reports:fees:${currentUser.userId}:${currentUser.schoolId || 'global'}:${JSON.stringify({ studentId, classId, status, startDate, endDate, page, limit })}`;

    return this.cache.getOrSet(
      cacheKey,
      async () => {
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);

        const [fees, paidAgg, pendingAgg, overdueAgg] = await Promise.all([
          this.prisma.fee.findMany({
            where,
            skip,
            take: limit,
            select: {
              id: true,
              amount: true,
              status: true,
              dueDate: true,
              studentId: true,
              createdAt: true,
              updatedAt: true,
              student: {
                select: {
                  id: true,
                  rollNumber: true,
                  user: {
                    select: {
                      id: true,
                      firstName: true,
                      lastName: true,
                    },
                  },
                  class: {
                    select: {
                      id: true,
                      name: true,
                    },
                  },
                },
              },
            },
            orderBy: { dueDate: 'asc' },
          }),
          this.prisma.fee.aggregate({
            where: { AND: [where, { status: FeeStatus.PAID }] },
            _count: { _all: true },
            _sum: { amount: true },
          }),
          this.prisma.fee.aggregate({
            where: {
              AND: [where, { status: FeeStatus.PENDING, dueDate: { gte: todayStart } }],
            },
            _count: { _all: true },
            _sum: { amount: true },
          }),
          this.prisma.fee.aggregate({
            where: {
              AND: [
                where,
                {
                  OR: [
                    { status: FeeStatus.OVERDUE },
                    { status: FeeStatus.PENDING, dueDate: { lt: todayStart } },
                  ],
                },
              ],
            },
            _count: { _all: true },
            _sum: { amount: true },
          }),
        ]);

        const feesWithStatus = fees.map((fee) => ({
          ...fee,
          status: this.calculateFeeStatus(fee.dueDate, fee.status),
        }));

        const paidFees = paidAgg._count._all;
        const pendingFees = pendingAgg._count._all;
        const overdueFees = overdueAgg._count._all;
        const totalFees = paidFees + pendingFees + overdueFees;

        const paidAmount = paidAgg._sum.amount || 0;
        const pendingAmount = pendingAgg._sum.amount || 0;
        const overdueAmount = overdueAgg._sum.amount || 0;
        const totalAmount = paidAmount + pendingAmount + overdueAmount;

        // Group paginated slice by student
        const studentStats = feesWithStatus.reduce(
          (acc, fee) => {
            const stId = fee.studentId;
            if (!acc[stId]) {
              acc[stId] = {
                student: fee.student,
                totalFees: 0,
                paidFees: 0,
                pendingFees: 0,
                overdueFees: 0,
                totalAmount: 0,
                paidAmount: 0,
                pendingAmount: 0,
                overdueAmount: 0,
              };
            }
            acc[stId].totalFees++;
            acc[stId].totalAmount += fee.amount;
            if (fee.status === FeeStatus.PAID) {
              acc[stId].paidFees++;
              acc[stId].paidAmount += fee.amount;
            }
            if (fee.status === FeeStatus.PENDING) {
              acc[stId].pendingFees++;
              acc[stId].pendingAmount += fee.amount;
            }
            if (fee.status === FeeStatus.OVERDUE) {
              acc[stId].overdueFees++;
              acc[stId].overdueAmount += fee.amount;
            }
            return acc;
          },
          {} as Record<string, any>,
        );

        const studentDetails = Object.values(studentStats).map((stat: any) => ({
          ...stat,
          totalAmount: stat.totalAmount.toFixed(2),
          paidAmount: stat.paidAmount.toFixed(2),
          pendingAmount: stat.pendingAmount.toFixed(2),
          overdueAmount: stat.overdueAmount.toFixed(2),
        }));

        return {
          summary: {
            totalFees,
            paidFees,
            pendingFees,
            overdueFees,
            totalAmount: totalAmount.toFixed(2),
            paidAmount: paidAmount.toFixed(2),
            pendingAmount: pendingAmount.toFixed(2),
            overdueAmount: overdueAmount.toFixed(2),
          },
          byStudent: studentDetails,
          details: feesWithStatus,
          data: feesWithStatus,
          meta: {
            page,
            limit,
            total: totalFees,
            totalPages: Math.ceil(totalFees / limit),
          },
        };
      },
      CACHE_TTL.DASHBOARD_SECONDS,
    );
  }

  /**
   * Exams Report
   * Aggregated queries with role-based access
   */
  async getExamsReport(
    examsReportDto: ExamsReportDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    const { studentId, classId, examId, examType } = examsReportDto;
    const { page, limit, skip } = normalizePagination(examsReportDto, 50);

    // Build where clause based on role
    const where: any = {};

    if (currentUser.role === Role.STUDENT) {
      // STUDENT can only view their own exam results
      const student = await this.prisma.student.findFirst({
        where: {
          userId: currentUser.userId,
        },
        select: { id: true },
      });

      if (!student) {
        throw new NotFoundException('Student profile not found');
      }

      where.studentId = student.id;
    } else if (currentUser.role === Role.PARENT) {
      // PARENT can view exam results for linked students
      const parent = await this.prisma.parent.findFirst({
        where: {
          userId: currentUser.userId,
        },
        select: {
          id: true,
          students: { select: { id: true } },
        },
      });

      if (!parent) {
        throw new NotFoundException('Parent profile not found');
      }

      const linkedStudentIds = parent.students.map((s) => s.id);

      if (linkedStudentIds.length === 0) {
        return {
          summary: {
            totalExams: 0,
            totalResults: 0,
            averageMarks: '0.00',
            highestMarks: '0.00',
            lowestMarks: '0.00',
          },
          byExam: [],
          byStudent: [],
          details: [],
          data: [],
          meta: { page, limit, total: 0, totalPages: 0 },
        };
      }

      where.studentId = { in: linkedStudentIds };

      if (studentId && !linkedStudentIds.includes(studentId)) {
        throw new ForbiddenException(
          'Access denied. You can only view exam results for your linked students',
        );
      }
    } else if (
      currentUser.role === Role.SCHOOL_ADMIN ||
      currentUser.role === Role.TEACHER
    ) {
      // SCHOOL_ADMIN/TEACHER can view exam results in their school
      if (!currentUser.schoolId) {
        throw new ForbiddenException('User must be associated with a school');
      }

      where.exam = {
        class: {
          schoolId: currentUser.schoolId,
        },
      };

      if (classId) {
        where.exam.classId = classId;
      }

      if (studentId) {
        where.studentId = studentId;
      }

      if (examId) {
        where.examId = examId;
      }

      if (examType) {
        where.exam = {
          ...where.exam,
          type: examType,
        };
      }
    } else {
      throw new ForbiddenException('Access denied');
    }

    const cacheKey = `reports:exams:${currentUser.userId}:${currentUser.schoolId || 'global'}:${JSON.stringify({ studentId, classId, examId, examType, page, limit })}`;

    return this.cache.getOrSet(
      cacheKey,
      async () => {
        const [examResults, aggregateStats, examGroups] = await Promise.all([
          this.prisma.examResult.findMany({
            where,
            skip,
            take: limit,
            select: {
              id: true,
              marks: true,
              examId: true,
              studentId: true,
              exam: {
                select: {
                  id: true,
                  name: true,
                  type: true,
                  date: true,
                  class: {
                    select: {
                      id: true,
                      name: true,
                    },
                  },
                },
              },
              student: {
                select: {
                  id: true,
                  rollNumber: true,
                  user: {
                    select: {
                      id: true,
                      firstName: true,
                      lastName: true,
                    },
                  },
                  class: {
                    select: {
                      id: true,
                      name: true,
                    },
                  },
                },
              },
            },
            orderBy: {
              exam: {
                date: 'desc',
              },
            },
          }),
          this.prisma.examResult.aggregate({
            where,
            _count: { _all: true },
            _avg: { marks: true },
            _max: { marks: true },
            _min: { marks: true },
          }),
          this.prisma.examResult.groupBy({
            by: ['examId'],
            where,
          }),
        ]);

        const totalResults = aggregateStats._count._all;
        const averageMarks =
          totalResults > 0 ? (aggregateStats._avg.marks || 0).toFixed(2) : '0.00';
        const highestMarks =
          totalResults > 0 && aggregateStats._max.marks !== null
            ? aggregateStats._max.marks.toFixed(2)
            : '0.00';
        const lowestMarks =
          totalResults > 0 && aggregateStats._min.marks !== null
            ? aggregateStats._min.marks.toFixed(2)
            : '0.00';
        const totalExams = examGroups.length;

        // Group paginated slice by exam
        const examStats = examResults.reduce(
          (acc, result) => {
            const exId = result.examId;
            if (!acc[exId]) {
              acc[exId] = {
                exam: result.exam,
                totalResults: 0,
                totalMarks: 0,
                highestMarks: 0,
                lowestMarks: Infinity,
              };
            }
            acc[exId].totalResults++;
            acc[exId].totalMarks += result.marks;
            if (result.marks > acc[exId].highestMarks) {
              acc[exId].highestMarks = result.marks;
            }
            if (result.marks < acc[exId].lowestMarks) {
              acc[exId].lowestMarks = result.marks;
            }
            return acc;
          },
          {} as Record<string, any>,
        );

        const examDetails = Object.values(examStats).map((stat: any) => ({
          ...stat,
          averageMarks:
            stat.totalResults > 0
              ? (stat.totalMarks / stat.totalResults).toFixed(2)
              : '0.00',
          highestMarks: stat.highestMarks.toFixed(2),
          lowestMarks:
            stat.lowestMarks === Infinity ? '0.00' : stat.lowestMarks.toFixed(2),
        }));

        // Group paginated slice by student
        const studentStats = examResults.reduce(
          (acc, result) => {
            const stId = result.studentId;
            if (!acc[stId]) {
              acc[stId] = {
                student: result.student,
                totalExams: 0,
                totalMarks: 0,
                highestMarks: 0,
                lowestMarks: Infinity,
              };
            }
            acc[stId].totalExams++;
            acc[stId].totalMarks += result.marks;
            if (result.marks > acc[stId].highestMarks) {
              acc[stId].highestMarks = result.marks;
            }
            if (result.marks < acc[stId].lowestMarks) {
              acc[stId].lowestMarks = result.marks;
            }
            return acc;
          },
          {} as Record<string, any>,
        );

        const studentDetails = Object.values(studentStats).map((stat: any) => ({
          ...stat,
          averageMarks:
            stat.totalExams > 0
              ? (stat.totalMarks / stat.totalExams).toFixed(2)
              : '0.00',
          highestMarks: stat.highestMarks.toFixed(2),
          lowestMarks:
            stat.lowestMarks === Infinity ? '0.00' : stat.lowestMarks.toFixed(2),
        }));

        return {
          summary: {
            totalExams,
            totalResults,
            averageMarks,
            highestMarks,
            lowestMarks,
          },
          byExam: examDetails,
          byStudent: studentDetails,
          details: examResults,
          data: examResults,
          meta: {
            page,
            limit,
            total: totalResults,
            totalPages: Math.ceil(totalResults / limit),
          },
        };
      },
      CACHE_TTL.DASHBOARD_SECONDS,
    );
  }
}
