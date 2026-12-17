import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  MarkAttendanceDto,
  MarkTeacherAttendanceDto,
  TeacherAttendanceQueryDto,
  TeacherAttendanceStatus,
} from './dto/mark-attendance.dto';
import { UpdateAttendanceDto } from './dto/update-attendance.dto';
import { ViewAttendanceDto } from './dto/view-attendance.dto';
import { MonthlyReportDto } from './dto/monthly-report.dto';
import { PaginatedResult, normalizePagination } from '../common/utils/pagination.dto';
import { CACHE_TTL, RedisCacheService } from '../common/cache/redis-cache.service';
import { Role, AttendanceStatus } from '@prisma/client';

@Injectable()
export class AttendanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: RedisCacheService,
  ) {}

  /**
   * Mark daily attendance per class
   * Only TEACHER can mark attendance
   */
  async markAttendance(
    markAttendanceDto: MarkAttendanceDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (currentUser.role !== Role.TEACHER) {
      throw new ForbiddenException('Only TEACHER can mark attendance');
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException('Teacher must be associated with a school');
    }

    const { classId, date, students } = markAttendanceDto;

    // Verify teacher exists
    const teacher = await this.prisma.teacher.findFirst({
      where: {
        userId: currentUser.userId,
      },
      select: { id: true },
    });

    if (!teacher) {
      throw new NotFoundException('Teacher profile not found');
    }

    // Verify class exists and belongs to school
    const classEntity = await this.prisma.class.findUnique({
      where: { id: classId },
      select: { id: true, name: true, schoolId: true },
    });

    if (!classEntity) {
      throw new NotFoundException(`Class with ID ${classId} not found`);
    }

    if (classEntity.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only mark attendance for classes in your school',
      );
    }

    const attendanceDate = new Date(date);
    attendanceDate.setHours(0, 0, 0, 0);

    // Validate all students belong to the class
    const studentIds = students.map((s) => s.studentId);
    const classStudents = await this.prisma.student.findMany({
      where: {
        id: { in: studentIds },
        classId,
      },
      select: { id: true },
    });

    if (classStudents.length !== studentIds.length) {
      throw new BadRequestException(
        'One or more students do not belong to this class',
      );
    }

    // Batch check existing attendance + upsert without N+1 queries inside transaction
    const syncResult = await this.prisma.$transaction(async (tx) => {
      const existingRecords = await tx.attendance.findMany({
        where: {
          studentId: { in: studentIds },
          date: attendanceDate,
        },
        select: { id: true, studentId: true },
      });

      const existingMap = new Map(existingRecords.map((r) => [r.studentId, r.id]));
      const toCreate: { studentId: string; date: Date; status: AttendanceStatus }[] = [];
      const updateOps: Promise<any>[] = [];

      for (const student of students) {
        const existingId = existingMap.get(student.studentId);
        if (existingId) {
          updateOps.push(
            tx.attendance.update({
              where: { id: existingId },
              data: { status: student.status },
              select: { id: true, studentId: true, status: true, date: true },
            }),
          );
        } else {
          toCreate.push({
            studentId: student.studentId,
            date: attendanceDate,
            status: student.status,
          });
        }
      }

      if (toCreate.length > 0) {
        await tx.attendance.createMany({ data: toCreate });
      }
      if (updateOps.length > 0) {
        await Promise.all(updateOps);
      }

      return {
        message: `Attendance synchronized for ${students.length} student(s)`,
        date: attendanceDate,
        class: {
          id: classEntity.id,
          name: classEntity.name,
        },
        createdCount: toCreate.length,
        updatedCount: updateOps.length,
      };
    });

    await Promise.all([
      this.cache.del(`attendance:overview:${currentUser.schoolId}`),
      this.cache.delByPrefix(`dashboard:`),
    ]);

    return syncResult;
  }

  /**
   * Auto-mark absent students via cron job
   * Marks all students in a class as ABSENT if not marked by end of day
   */
  async autoMarkAbsent(classId: string, date: Date) {
    // Get all students in the class
    const students = await this.prisma.student.findMany({
      where: {
        classId,
      },
    });

    if (students.length === 0) {
      return { message: 'No students found in class' };
    }

    const attendanceDate = new Date(date);
    attendanceDate.setHours(0, 0, 0, 0);

    // Get students who already have attendance marked
    const existingAttendance = await this.prisma.attendance.findMany({
      where: {
        studentId: { in: students.map((s) => s.id) },
        date: attendanceDate,
      },
    });

    const markedStudentIds = existingAttendance.map((a) => a.studentId);
    const unmarkedStudents = students.filter(
      (s) => !markedStudentIds.includes(s.id),
    );

    if (unmarkedStudents.length === 0) {
      return { message: 'All students already have attendance marked' };
    }

    // Mark unmarked students as ABSENT
    const attendanceRecords = await Promise.all(
      unmarkedStudents.map((student) =>
        this.prisma.attendance.create({
          data: {
            studentId: student.id,
            date: attendanceDate,
            status: AttendanceStatus.ABSENT,
          },
        }),
      ),
    );

    return {
      message: `Auto-marked ${attendanceRecords.length} student(s) as ABSENT`,
      date: attendanceDate,
      records: attendanceRecords.length,
    };
  }

  /**
   * View attendance
   * - TEACHER can view attendance for their classes
   * - STUDENT can view their own attendance
   * - PARENT can view attendance for their linked students
   */
  async findAll(
    viewAttendanceDto: ViewAttendanceDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ): Promise<PaginatedResult<any>> {
    const {
      studentId,
      classId,
      startDate,
      endDate,
    } = viewAttendanceDto;
    const { page, limit, skip } = normalizePagination(viewAttendanceDto, 10);

    const where: any = {};

    if (currentUser.role === Role.TEACHER) {
      if (!currentUser.schoolId) {
        throw new ForbiddenException(
          'Teacher must be associated with a school',
        );
      }

      // TEACHER can view attendance for classes in their school
      if (classId) {
        const classEntity = await this.prisma.class.findUnique({
          where: { id: classId },
        });

        if (!classEntity) {
          throw new NotFoundException(`Class with ID ${classId} not found`);
        }

        if (classEntity.schoolId !== currentUser.schoolId) {
          throw new ForbiddenException(
            'Access denied. You can only view attendance for classes in your school',
          );
        }

        where.student = {
          classId,
        };
      } else {
        where.student = {
          schoolId: currentUser.schoolId,
        };
      }
    } else if (currentUser.role === Role.STUDENT) {
      // STUDENT can only view their own attendance
      const student = await this.prisma.student.findFirst({
        where: {
          userId: currentUser.userId,
        },
      });

      if (!student) {
        throw new NotFoundException('Student profile not found');
      }

      where.studentId = student.id;
    } else if (currentUser.role === Role.PARENT) {
      // PARENT can view attendance for their linked students
      const parent = await this.prisma.parent.findFirst({
        where: {
          userId: currentUser.userId,
        },
        include: {
          students: true,
        },
      });

      if (!parent) {
        throw new NotFoundException('Parent profile not found');
      }

      const linkedStudentIds = parent.students.map((s) => s.id);

      if (linkedStudentIds.length === 0) {
        return {
          data: [],
          meta: {
            page,
            limit,
            total: 0,
            totalPages: 0,
          },
        };
      }

      where.studentId = { in: linkedStudentIds };

      // If specific studentId is provided, verify it's linked
      if (studentId && !linkedStudentIds.includes(studentId)) {
        throw new ForbiddenException(
          'Access denied. You can only view attendance for your linked students',
        );
      }
    } else {
      throw new ForbiddenException(
        'Only TEACHER, STUDENT, and PARENT can view attendance',
      );
    }

    // Filter by specific student if provided
    if (studentId) {
      where.studentId = studentId;
    }

    // Filter by date range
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

    const [data, total] = await Promise.all([
      this.prisma.attendance.findMany({
        where,
        skip,
        take: limit,
        include: {
          student: {
            include: {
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
      this.prisma.attendance.count({ where }),
    ]);

    return {
      data,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get monthly attendance report
   * - STUDENT can view their own report
   * - PARENT can view report for their linked students
   */
  async getMonthlyReport(
    monthlyReportDto: MonthlyReportDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    const { studentId, month } = monthlyReportDto;

    // Parse month (YYYY-MM)
    const [year, monthNum] = month.split('-').map(Number);
    const startDate = new Date(year, monthNum - 1, 1);
    const endDate = new Date(year, monthNum, 0, 23, 59, 59, 999);

    // Verify student exists
    const student = await this.prisma.student.findUnique({
      where: { id: studentId },
      include: {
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
    });

    if (!student) {
      throw new NotFoundException(`Student with ID ${studentId} not found`);
    }

    // RBAC checks
    if (currentUser.role === Role.STUDENT) {
      const currentStudent = await this.prisma.student.findFirst({
        where: {
          userId: currentUser.userId,
        },
      });

      if (!currentStudent || currentStudent.id !== studentId) {
        throw new ForbiddenException(
          'Access denied. You can only view your own attendance report',
        );
      }
    } else if (currentUser.role === Role.PARENT) {
      const parent = await this.prisma.parent.findFirst({
        where: {
          userId: currentUser.userId,
        },
        include: {
          students: true,
        },
      });

      if (!parent) {
        throw new NotFoundException('Parent profile not found');
      }

      const linkedStudentIds = parent.students.map((s) => s.id);
      if (!linkedStudentIds.includes(studentId)) {
        throw new ForbiddenException(
          'Access denied. You can only view attendance reports for your linked students',
        );
      }
    } else if (
      currentUser.role !== Role.TEACHER &&
      currentUser.role !== Role.SCHOOL_ADMIN
    ) {
      throw new ForbiddenException(
        'Only TEACHER, STUDENT, PARENT, and SCHOOL_ADMIN can view attendance reports',
      );
    }

    // Get attendance records for the month
    const attendanceRecords = await this.prisma.attendance.findMany({
      where: {
        studentId,
        date: {
          gte: startDate,
          lte: endDate,
        },
      },
      orderBy: { date: 'asc' },
    });

    // Calculate statistics
    const totalDays = endDate.getDate();
    const present = attendanceRecords.filter(
      (a) => a.status === AttendanceStatus.PRESENT,
    ).length;
    const absent = attendanceRecords.filter(
      (a) => a.status === AttendanceStatus.ABSENT,
    ).length;
    const late = attendanceRecords.filter(
      (a) => a.status === AttendanceStatus.LATE,
    ).length;
    const markedDays = attendanceRecords.length;
    const unmarkedDays = totalDays - markedDays;
    const attendancePercentage =
      markedDays > 0 ? ((present / markedDays) * 100).toFixed(2) : '0.00';

    return {
      student: {
        id: student.id,
        name: `${student.user.firstName} ${student.user.lastName}`,
        rollNumber: student.rollNumber,
        class: student.class.name,
        section: student.section.name,
      },
      month,
      period: {
        startDate,
        endDate,
        totalDays,
      },
      statistics: {
        present,
        absent,
        late,
        markedDays,
        unmarkedDays,
        attendancePercentage: `${attendancePercentage}%`,
      },
      records: attendanceRecords,
    };
  }

  /**
   * Update attendance
   * Only TEACHER can update attendance
   */
  async update(
    id: string,
    updateAttendanceDto: UpdateAttendanceDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (currentUser.role !== Role.TEACHER) {
      throw new ForbiddenException('Only TEACHER can update attendance');
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException('Teacher must be associated with a school');
    }

    const attendance = await this.prisma.attendance.findUnique({
      where: { id },
      include: {
        student: {
          include: {
            class: true,
          },
        },
      },
    });

    if (!attendance) {
      throw new NotFoundException(`Attendance with ID ${id} not found`);
    }

    // Verify attendance belongs to teacher's school
    if (attendance.student.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only update attendance for students in your school',
      );
    }

    const updatedAttendance = await this.prisma.attendance.update({
      where: { id },
      data: updateAttendanceDto,
      include: {
        student: {
          include: {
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
    });

    return updatedAttendance;
  }

  /**
   * Delete attendance
   * Only TEACHER can delete attendance
   */
  async remove(
    id: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (currentUser.role !== Role.TEACHER) {
      throw new ForbiddenException('Only TEACHER can delete attendance');
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException('Teacher must be associated with a school');
    }

    const attendance = await this.prisma.attendance.findUnique({
      where: { id },
      include: {
        student: true,
      },
    });

    if (!attendance) {
      throw new NotFoundException(`Attendance with ID ${id} not found`);
    }

    // Verify attendance belongs to teacher's school
    if (attendance.student.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only delete attendance for students in your school',
      );
    }

    await this.prisma.attendance.delete({
      where: { id },
    });

    return {
      message: 'Attendance record deleted successfully',
    };
  }

  /**
   * Get attendance overview for dashboard
   * Accessible by SCHOOL_ADMIN, TEACHER, SUPER_ADMIN
   */
  async getOverview(currentUser: {
    userId: string;
    role: Role;
    schoolId?: string;
  }) {
    let schoolId = currentUser.schoolId;

    if (!schoolId) {
      const firstSchool = await this.prisma.school.findFirst({ select: { id: true } });
      if (!firstSchool) {
        return {
          overview: {
            studentPresence: 0,
            staffPresence: 0,
            absences: 0,
            totalStudents: 0,
            totalTeachers: 0,
            totalClasses: 0,
          },
          weeklyTrend: [],
          classBreakdown: [],
          recentRecords: [],
        };
      }
      schoolId = firstSchool.id;
    }

    return this.cache.getOrSet(
      `attendance:overview:${schoolId}`,
      async () => {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const tomorrow = new Date(today);
        tomorrow.setDate(tomorrow.getDate() + 1);

        const startDate = new Date();
        startDate.setDate(startDate.getDate() - 6);
        startDate.setHours(0, 0, 0, 0);

        const [
          totalStudents,
          totalTeachers,
          totalClasses,
          todayAttendance,
          weekAttendance,
          classes,
          recentRecords,
        ] = await Promise.all([
          this.prisma.student.count({
            where: { schoolId, user: { isActive: true } },
          }),
          this.prisma.teacher.count({
            where: { schoolId, user: { isActive: true } },
          }),
          this.prisma.class.count({
            where: { schoolId },
          }),
          this.prisma.attendance.findMany({
            where: {
              date: { gte: today, lt: tomorrow },
              student: { schoolId },
            },
            select: {
              status: true,
              student: {
                select: { classId: true },
              },
            },
          }),
          this.prisma.attendance.findMany({
            where: {
              date: { gte: startDate, lt: tomorrow },
              student: { schoolId },
            },
            select: {
              date: true,
              status: true,
            },
          }),
          this.prisma.class.findMany({
            where: { schoolId },
            select: {
              id: true,
              name: true,
              _count: {
                select: { students: true },
              },
            },
            orderBy: { name: 'asc' },
          }),
          this.prisma.attendance.findMany({
            where: {
              student: { schoolId },
            },
            orderBy: { date: 'desc' },
            take: 10,
            select: {
              id: true,
              date: true,
              status: true,
              student: {
                select: {
                  rollNumber: true,
                  user: { select: { firstName: true, lastName: true } },
                  class: { select: { name: true } },
                  section: { select: { name: true } },
                },
              },
            },
          }),
        ]);

        const totalTodayRecords = todayAttendance.length;
        const todayPresent = todayAttendance.filter(
          (a) => a.status === AttendanceStatus.PRESENT,
        ).length;
        const todayAbsent = todayAttendance.filter(
          (a) => a.status === AttendanceStatus.ABSENT,
        ).length;

        const studentPresence =
          totalTodayRecords > 0
            ? Math.round((todayPresent / totalTodayRecords) * 100)
            : 0;

        const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
        const todayStaffLog = await this.prisma.systemLog.findFirst({
          where: {
            level: 'TEACHER_ATTENDANCE',
            message: { startsWith: `[TEACHER_ATTENDANCE|${schoolId}|${todayKey}]|` },
          },
          orderBy: { createdAt: 'desc' },
        });
        const parsedStaffSnapshot = todayStaffLog
          ? this.parseTeacherSnapshotLog(todayStaffLog.message, schoolId)
          : null;
        const todayStaffRecords = parsedStaffSnapshot?.records || [];
        const todayStaffPresent = todayStaffRecords.filter(
          (r) => r.status === TeacherAttendanceStatus.PRESENT,
        ).length;
        const staffMarkedToday = todayStaffRecords.length > 0;
        const staffPresence = staffMarkedToday
          ? Math.round((todayStaffPresent / todayStaffRecords.length) * 100)
          : 0;
        const absences = todayAbsent;

        const weeklyTrend = [];
        for (let i = 6; i >= 0; i--) {
          const d = new Date();
          d.setDate(d.getDate() - i);
          d.setHours(0, 0, 0, 0);

          const nextD = new Date(d);
          nextD.setDate(nextD.getDate() + 1);

          const dayRecords = weekAttendance.filter(
            (a) => a.date >= d && a.date < nextD,
          );
          const total = dayRecords.length;
          const present = dayRecords.filter(
            (a) => a.status === AttendanceStatus.PRESENT,
          ).length;
          const percentage = total > 0 ? Math.round((present / total) * 100) : 0;

          weeklyTrend.push({
            day: d.toLocaleDateString('en-US', { weekday: 'short' }).toUpperCase(),
            date: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
            percentage,
            present,
            absent: total - present,
            total,
            isToday: i === 0,
            isWeekend: d.getDay() === 0,
          });
        }

        const classPresentCount = new Map<string, number>();
        for (const rec of todayAttendance) {
          if (rec.status === AttendanceStatus.PRESENT && rec.student?.classId) {
            const cId = rec.student.classId;
            classPresentCount.set(cId, (classPresentCount.get(cId) || 0) + 1);
          }
        }

        const classBreakdown = classes
          .filter((cls) => cls._count.students > 0)
          .map((cls) => {
            const clsTotal = cls._count.students;
            const clsPresent = classPresentCount.get(cls.id) || 0;
            return {
              classId: cls.id,
              className: cls.name,
              totalStudents: clsTotal,
              presentCount: clsPresent,
              absentCount: Math.max(0, clsTotal - clsPresent),
              percentage: Math.round((clsPresent / clsTotal) * 100),
            };
          });

        return {
          overview: {
            studentPresence,
            staffPresence,
            absences,
            totalStudents,
            totalTeachers,
            totalClasses,
            todayPresent,
            todayAbsent,
            todayStaffPresent,
            staffMarkedToday,
          },
          weeklyTrend,
          classBreakdown,
          recentRecords: recentRecords.map((r) => ({
            id: r.id,
            studentName: `${r.student.user.firstName} ${r.student.user.lastName}`,
            rollNumber: r.student.rollNumber,
            className: `${r.student.class?.name || ''} ${r.student.section?.name ? '-' + r.student.section.name : ''}`.trim(),
            status: r.status,
            date: r.date,
          })),
        };
      },
      CACHE_TTL.DASHBOARD_SECONDS,
    );
  }

  private resolveTeacherDateKey(rawDate?: string): string {
    if (!rawDate) {
      return new Date().toISOString().slice(0, 10);
    }
    const isoPrefixMatch = String(rawDate).trim().match(/^(\d{4}-\d{2}-\d{2})/);
    if (isoPrefixMatch) {
      return isoPrefixMatch[1];
    }
    const parsed = new Date(rawDate);
    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException('Invalid attendance date');
    }
    return parsed.toISOString().slice(0, 10);
  }

  private async resolveSchoolIdForTeachers(currentUser: {
    schoolId?: string;
  }): Promise<string> {
    if (currentUser.schoolId) {
      return currentUser.schoolId;
    }
    const firstSchool = await this.prisma.school.findFirst({
      select: { id: true },
    });
    if (!firstSchool) {
      throw new ForbiddenException('User must be associated with a school');
    }
    return firstSchool.id;
  }

  private parseTeacherSnapshotLog(
    message: string,
    expectedSchoolId: string,
  ): {
    date: string;
    recordedAt: string;
    recordedBy?: string;
    records: Array<{ teacherId: string; status: TeacherAttendanceStatus }>;
  } | null {
    const match = message.match(
      /^\[TEACHER_ATTENDANCE\|([^|]+)\|(\d{4}-\d{2}-\d{2})\]\|([\s\S]+)$/,
    );
    if (!match || match[1] !== expectedSchoolId) {
      return null;
    }
    try {
      const parsed = JSON.parse(match[3]);
      if (!parsed || !Array.isArray(parsed.records)) {
        return null;
      }
      return {
        date: parsed.date || match[2],
        recordedAt: parsed.recordedAt || '',
        recordedBy: parsed.recordedBy,
        records: parsed.records,
      };
    } catch {
      return null;
    }
  }

  /**
   * Mark daily attendance for teachers/staff.
   */
  async markTeacherAttendance(
    dto: MarkTeacherAttendanceDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (!dto.records || dto.records.length === 0) {
      throw new BadRequestException('At least one teacher attendance record is required');
    }

    const schoolId = await this.resolveSchoolIdForTeachers(currentUser);
    const dateKey = this.resolveTeacherDateKey(dto.date);

    const dedupMap = new Map<string, TeacherAttendanceStatus>();
    for (const item of dto.records) {
      dedupMap.set(item.teacherId, item.status);
    }
    const teacherIds = Array.from(dedupMap.keys());

    const teachers = await this.prisma.teacher.findMany({
      where: {
        id: { in: teacherIds },
        schoolId,
      },
      select: {
        id: true,
        qualification: true,
        experience: true,
        user: { select: { firstName: true, lastName: true, email: true } },
      },
    });

    if (teachers.length !== teacherIds.length) {
      throw new NotFoundException(
        'One or more teachers were not found in your school',
      );
    }

    const normalizedRecords = teacherIds.map((teacherId) => ({
      teacherId,
      status: dedupMap.get(teacherId)!,
    }));

    const prefix = `[TEACHER_ATTENDANCE|${schoolId}|${dateKey}]|`;
    const snapshot = {
      schoolId,
      date: dateKey,
      recordedBy: currentUser.userId,
      recordedAt: new Date().toISOString(),
      records: normalizedRecords,
    };

    await this.prisma.$transaction(async (tx) => {
      await tx.systemLog.deleteMany({
        where: {
          level: 'TEACHER_ATTENDANCE',
          message: { startsWith: prefix },
        },
      });
      await tx.systemLog.create({
        data: {
          level: 'TEACHER_ATTENDANCE',
          message: `${prefix}${JSON.stringify(snapshot)}`,
        },
      });
    });

    await Promise.all([
      this.cache.del(`attendance:overview:${schoolId}`),
      this.cache.delByPrefix(`attendance:teachers:${schoolId}:`),
      this.cache.delByPrefix(`dashboard:`),
    ]);

    const presentCount = normalizedRecords.filter(
      (r) => r.status === TeacherAttendanceStatus.PRESENT,
    ).length;

    return {
      message: `Teacher attendance saved for ${normalizedRecords.length} staff member(s)`,
      date: dateKey,
      count: normalizedRecords.length,
      summary: {
        total: normalizedRecords.length,
        present: presentCount,
        absent: normalizedRecords.filter((r) => r.status === TeacherAttendanceStatus.ABSENT).length,
        late: normalizedRecords.filter((r) => r.status === TeacherAttendanceStatus.LATE).length,
        excused: normalizedRecords.filter((r) => r.status === TeacherAttendanceStatus.EXCUSED).length,
      },
      records: normalizedRecords,
    };
  }

  /**
   * Fetch saved teacher/staff attendance for a single day or date range / month.
   */
  async getTeacherAttendance(
    query: TeacherAttendanceQueryDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    const schoolId = await this.resolveSchoolIdForTeachers(currentUser);

    let startKey: string;
    let endKey: string;
    let singleDateKey: string | null = null;

    if (query.month && /^\d{4}-\d{2}$/.test(query.month)) {
      const [yearStr, monthStr] = query.month.split('-');
      const year = Number(yearStr);
      const month = Number(monthStr);
      const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
      startKey = `${query.month}-01`;
      endKey = `${query.month}-${String(lastDay).padStart(2, '0')}`;
    } else if (query.startDate || query.endDate) {
      startKey = this.resolveTeacherDateKey(query.startDate || query.endDate);
      endKey = this.resolveTeacherDateKey(query.endDate || query.startDate);
    } else {
      singleDateKey = this.resolveTeacherDateKey(query.date);
      startKey = singleDateKey;
      endKey = singleDateKey;
    }

    if (startKey > endKey) {
      throw new BadRequestException('startDate must be on or before endDate');
    }

    const teachers = await this.prisma.teacher.findMany({
      where: {
        schoolId,
        ...(query.teacherId ? { id: query.teacherId } : {}),
      },
      select: {
        id: true,
        qualification: true,
        experience: true,
        user: {
          select: {
            firstName: true,
            lastName: true,
            email: true,
          },
        },
      },
      orderBy: [{ user: { firstName: 'asc' } }],
    });

    const teacherMap = new Map(teachers.map((t) => [t.id, t]));

    const logs = await this.prisma.systemLog.findMany({
      where: {
        level: 'TEACHER_ATTENDANCE',
        message: { startsWith: `[TEACHER_ATTENDANCE|${schoolId}|` },
      },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });

    const snapshotsByDate = new Map<
      string,
      ReturnType<AttendanceService['parseTeacherSnapshotLog']>
    >();

    for (const log of logs) {
      const parsed = this.parseTeacherSnapshotLog(log.message, schoolId);
      if (!parsed) continue;
      if (parsed.date < startKey || parsed.date > endKey) continue;
      if (!snapshotsByDate.has(parsed.date)) {
        snapshotsByDate.set(parsed.date, parsed);
      }
    }

    const records: Array<{
      date: string;
      teacherId: string;
      name: string;
      employeeId: string;
      designation: string;
      department: string;
      status: TeacherAttendanceStatus;
      recordedAt: string;
    }> = [];

    const statsByTeacher = new Map<
      string,
      {
        teacherId: string;
        name: string;
        employeeId: string;
        designation: string;
        department: string;
        totalDays: number;
        present: number;
        absent: number;
        late: number;
        excused: number;
      }
    >();

    for (const teacher of teachers) {
      statsByTeacher.set(teacher.id, {
        teacherId: teacher.id,
        name: `${teacher.user.firstName} ${teacher.user.lastName}`.trim(),
        employeeId: `TCH-${teacher.id.slice(0, 6).toUpperCase()}`,
        designation: teacher.qualification || 'Teacher',
        department: `${teacher.experience ?? 0} yrs exp`,
        totalDays: 0,
        present: 0,
        absent: 0,
        late: 0,
        excused: 0,
      });
    }

    const sortedDates = Array.from(snapshotsByDate.keys()).sort((a, b) =>
      b.localeCompare(a),
    );

    for (const dateKey of sortedDates) {
      const snapshot = snapshotsByDate.get(dateKey);
      if (!snapshot) continue;

      for (const rec of snapshot.records) {
        if (query.teacherId && rec.teacherId !== query.teacherId) continue;
        const teacher = teacherMap.get(rec.teacherId);
        if (!teacher) continue;

        const name = `${teacher.user.firstName} ${teacher.user.lastName}`.trim();
        records.push({
          date: dateKey,
          teacherId: teacher.id,
          name,
          employeeId: `TCH-${teacher.id.slice(0, 6).toUpperCase()}`,
          designation: teacher.qualification || 'Teacher',
          department: `${teacher.experience ?? 0} yrs exp`,
          status: rec.status,
          recordedAt: snapshot.recordedAt,
        });

        const stat = statsByTeacher.get(teacher.id);
        if (stat) {
          stat.totalDays += 1;
          if (rec.status === TeacherAttendanceStatus.PRESENT) stat.present += 1;
          else if (rec.status === TeacherAttendanceStatus.ABSENT) stat.absent += 1;
          else if (rec.status === TeacherAttendanceStatus.LATE) stat.late += 1;
          else if (rec.status === TeacherAttendanceStatus.EXCUSED) stat.excused += 1;
        }
      }
    }

    const totalRecords = records.length;
    const present = records.filter((r) => r.status === TeacherAttendanceStatus.PRESENT).length;
    const absent = records.filter((r) => r.status === TeacherAttendanceStatus.ABSENT).length;
    const late = records.filter((r) => r.status === TeacherAttendanceStatus.LATE).length;
    const excused = records.filter((r) => r.status === TeacherAttendanceStatus.EXCUSED).length;

    const byTeacher = Array.from(statsByTeacher.values()).map((stat) => {
      const rate =
        stat.totalDays > 0
          ? Number(((stat.present / stat.totalDays) * 100).toFixed(1))
          : 0;
      return {
        ...stat,
        leaves: stat.absent + stat.excused,
        attendanceRate: rate,
      };
    });

    return {
      date: singleDateKey || endKey,
      startDate: startKey,
      endDate: endKey,
      saved: snapshotsByDate.size > 0,
      summary: {
        totalTeachers: teachers.length,
        totalRecords,
        present,
        absent,
        late,
        excused,
        attendanceRate:
          totalRecords > 0
            ? Number(((present / totalRecords) * 100).toFixed(1))
            : 0,
      },
      records,
      byTeacher,
    };
  }
}
