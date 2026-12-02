import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { AttendanceService } from './attendance.service';
import { AttendanceStatus } from '@prisma/client';

@Injectable()
export class AttendanceCronService {
  private readonly logger = new Logger(AttendanceCronService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly attendanceService: AttendanceService,
  ) {}

  /**
   * Auto-mark absent students daily at 11:59 PM
   * Marks all students who don't have attendance marked for the day as ABSENT
   */
  @Cron(CronExpression.EVERY_DAY_AT_11PM)
  async autoMarkAbsentDaily() {
    this.logger.log('Starting auto-mark absent job...');

    try {
      const today = new Date();
      today.setHours(0, 0, 0, 0);

      // Fetch active students across classes in one query (only needed IDs)
      const allStudents = await this.prisma.student.findMany({
        where: { user: { isActive: true } },
        select: { id: true },
      });

      if (allStudents.length === 0) {
        this.logger.log('Auto-mark absent job completed. Total marked: 0');
        return;
      }

      // Fetch all existing attendance records for today in one query
      const existingAttendance = await this.prisma.attendance.findMany({
        where: { date: today },
        select: { studentId: true },
      });

      const markedSet = new Set(existingAttendance.map((a) => a.studentId));
      const unmarkedRows = allStudents
        .filter((s) => !markedSet.has(s.id))
        .map((student) => ({
          studentId: student.id,
          date: today,
          status: AttendanceStatus.ABSENT,
        }));

      let totalMarked = 0;
      if (unmarkedRows.length > 0) {
        const result = await this.prisma.attendance.createMany({
          data: unmarkedRows,
          skipDuplicates: true,
        });
        totalMarked = result.count;
      }

      this.logger.log(
        `Auto-mark absent job completed. Total marked: ${totalMarked}`,
      );
    } catch (error) {
      this.logger.error('Error in auto-mark absent job:', error);
    }
  }
}
