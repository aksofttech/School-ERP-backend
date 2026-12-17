import {
  Injectable,
  Logger,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { AttendanceStatus, FeeStatus, Role } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RedisCacheService } from '../common/cache/redis-cache.service';
import { NotificationsService } from '../notifications/notifications.service';
import { JOB_NAMES, QUEUE_NAMES } from '../queue/queue.constants';
import { QueueService } from '../queue/queue.service';

const DEFAULT_CRON_TZ = process.env.CRON_TIMEZONE || 'Asia/Kolkata';

@Injectable()
export class ScheduledTasksService implements OnModuleInit {
  private readonly logger = new Logger(ScheduledTasksService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: RedisCacheService,
    @Optional() private readonly queueService?: QueueService,
    @Optional() private readonly notificationsService?: NotificationsService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (!this.queueService) return;

    this.queueService.registerHandler(
      QUEUE_NAMES.CRON_TASKS,
      JOB_NAMES.MIDNIGHT_ATTENDANCE_REPORT,
      async (ctx) => {
        await ctx.updateProgress({ percentage: 10, stage: 'Computing daily/monthly attendance...' });
        const result = await this.runMidnightAttendanceSummary();
        await ctx.updateProgress({ percentage: 100, stage: 'Completed' });
        return result;
      },
    );

    this.queueService.registerHandler(
      QUEUE_NAMES.CRON_TASKS,
      JOB_NAMES.MONTHLY_FEE_INVOICES,
      async (ctx) => {
        await ctx.updateProgress({ percentage: 10, stage: 'Generating monthly fee invoices...' });
        const result = await this.runMonthlyFeeInvoiceGeneration(
          new Date(),
          ctx.data?.schoolId,
        );
        await ctx.updateProgress({ percentage: 100, stage: 'Completed' });
        return result;
      },
    );

    if (process.env.NODE_ENV === 'test') return;

    // Schedule Bull repeatable jobs in Redis when Redis is ready
    setTimeout(async () => {
      if (!this.queueService) return;
      const scheduledMidnight = await this.queueService.scheduleRepeatable(
        QUEUE_NAMES.CRON_TASKS,
        JOB_NAMES.MIDNIGHT_ATTENDANCE_REPORT,
        { scheduledBy: 'bull-repeatable' },
        { cron: '0 0 * * *', tz: DEFAULT_CRON_TZ },
      );
      const scheduledMonthly = await this.queueService.scheduleRepeatable(
        QUEUE_NAMES.CRON_TASKS,
        JOB_NAMES.MONTHLY_FEE_INVOICES,
        { scheduledBy: 'bull-repeatable' },
        { cron: '0 0 1 * *', tz: DEFAULT_CRON_TZ },
      );
      if (scheduledMidnight || scheduledMonthly) {
        this.logger.log(
          `Registered Bull repeatable cron jobs (tz=${DEFAULT_CRON_TZ})`,
        );
      }
    }, 2500).unref();
  }

  /**
   * Fallback @Cron when Redis Bull repeatable jobs are not active
   */
  @Cron('0 0 * * *')
  async handleMidnightFallbackCron(): Promise<void> {
    if (process.env.NODE_ENV === 'test') return;
    if (this.queueService?.isRedisQueueReady(QUEUE_NAMES.CRON_TASKS)) {
      return; // Handled by Bull repeatable worker
    }
    await this.queueService?.enqueue(
      QUEUE_NAMES.CRON_TASKS,
      JOB_NAMES.MIDNIGHT_ATTENDANCE_REPORT,
      { scheduledBy: 'nest-schedule-fallback' },
    );
  }

  /**
   * Fallback @Cron for 1st of month fee invoice generation when Redis is offline
   */
  @Cron('0 0 1 * *')
  async handleMonthlyInvoicesFallbackCron(): Promise<void> {
    if (process.env.NODE_ENV === 'test') return;
    if (this.queueService?.isRedisQueueReady(QUEUE_NAMES.CRON_TASKS)) {
      return; // Handled by Bull repeatable worker
    }
    await this.queueService?.enqueue(
      QUEUE_NAMES.CRON_TASKS,
      JOB_NAMES.MONTHLY_FEE_INVOICES,
      { scheduledBy: 'nest-schedule-fallback' },
    );
  }

  async runMidnightAttendanceSummary(referenceDate = new Date()) {
    const yesterdayStart = new Date(referenceDate);
    yesterdayStart.setDate(yesterdayStart.getDate() - 1);
    yesterdayStart.setHours(0, 0, 0, 0);

    const yesterdayEnd = new Date(yesterdayStart);
    yesterdayEnd.setHours(23, 59, 59, 999);

    const monthStart = new Date(
      yesterdayStart.getFullYear(),
      yesterdayStart.getMonth(),
      1,
      0,
      0,
      0,
      0,
    );
    const monthKey = `${yesterdayStart.getFullYear()}-${String(
      yesterdayStart.getMonth() + 1,
    ).padStart(2, '0')}`;

    const schools = await this.prisma.school.findMany({
      select: { id: true, name: true },
    });

    const summaries: Array<{
      schoolId: string;
      schoolName: string;
      yesterdayTotal: number;
      yesterdayPresent: number;
      monthlyTotal: number;
      monthlyAttendanceRate: string;
    }> = [];

    for (const school of schools) {
      const [yesterdayRecords, monthRecords] = await Promise.all([
        this.prisma.attendance.findMany({
          where: {
            student: { schoolId: school.id },
            date: { gte: yesterdayStart, lte: yesterdayEnd },
          },
          select: { status: true },
        }),
        this.prisma.attendance.findMany({
          where: {
            student: { schoolId: school.id },
            date: { gte: monthStart, lte: yesterdayEnd },
          },
          select: { status: true },
        }),
      ]);

      const yPresent = yesterdayRecords.filter(
        (r) => r.status === AttendanceStatus.PRESENT,
      ).length;
      const mPresent = monthRecords.filter(
        (r) => r.status === AttendanceStatus.PRESENT,
      ).length;
      const mRate =
        monthRecords.length > 0
          ? `${((mPresent / monthRecords.length) * 100).toFixed(2)}%`
          : '0.00%';

      const summary = {
        schoolId: school.id,
        schoolName: school.name,
        month: monthKey,
        yesterdayDate: yesterdayStart.toISOString().split('T')[0],
        yesterdayTotal: yesterdayRecords.length,
        yesterdayPresent: yPresent,
        monthlyTotal: monthRecords.length,
        monthlyPresent: mPresent,
        monthlyAttendanceRate: mRate,
      };

      await this.cache.set(
        `reports:attendance:monthly-summary:${school.id}:${monthKey}`,
        summary,
        900,
      );

      await this.prisma.systemLog
        .create({
          data: {
            level: 'INFO',
            message: `[ATTENDANCE_CRON] Monthly attendance report (${monthKey}) for ${school.name}: ${mPresent}/${monthRecords.length} (${mRate}) | yesterday=${yPresent}/${yesterdayRecords.length}`,
          },
        })
        .catch(() => undefined);

      summaries.push({
        schoolId: school.id,
        schoolName: school.name,
        yesterdayTotal: yesterdayRecords.length,
        yesterdayPresent: yPresent,
        monthlyTotal: monthRecords.length,
        monthlyAttendanceRate: mRate,
      });
    }

    this.logger.log(
      `Midnight attendance summary computed for ${summaries.length} school(s) (${monthKey})`,
    );

    return {
      month: monthKey,
      schoolsProcessed: summaries.length,
      summaries,
    };
  }

  async runMonthlyFeeInvoiceGeneration(
    referenceDate = new Date(),
    scopedSchoolId?: string,
  ) {
    const year = referenceDate.getFullYear();
    const month = referenceDate.getMonth();
    const monthStart = new Date(year, month, 1, 0, 0, 0, 0);
    const monthEnd = new Date(year, month + 1, 0, 23, 59, 59, 999);
    const dueDate = new Date(year, month, 10, 18, 0, 0, 0);
    const monthKey = `${year}-${String(month + 1).padStart(2, '0')}`;
    const defaultAmount =
      Number(process.env.DEFAULT_MONTHLY_FEE_AMOUNT) || 2500;

    const students = await this.prisma.student.findMany({
      where: {
        ...(scopedSchoolId ? { schoolId: scopedSchoolId } : {}),
        user: { isActive: true },
      },
      select: {
        id: true,
        schoolId: true,
        fees: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { amount: true, dueDate: true },
        },
      },
    });

    if (students.length === 0) {
      return {
        month: monthKey,
        invoicesCreated: 0,
        skippedExisting: 0,
      };
    }

    const existingFeesThisMonth = await this.prisma.fee.findMany({
      where: {
        studentId: { in: students.map((s) => s.id) },
        dueDate: { gte: monthStart, lte: monthEnd },
      },
      select: { studentId: true },
    });

    const alreadyBilledSet = new Set(
      existingFeesThisMonth.map((f) => f.studentId),
    );

    const rowsToCreate = students
      .filter((s) => !alreadyBilledSet.has(s.id))
      .map((s) => ({
        studentId: s.id,
        amount:
          s.fees[0]?.amount && s.fees[0].amount > 0
            ? s.fees[0].amount
            : defaultAmount,
        status: FeeStatus.PENDING,
        dueDate,
      }));

    let invoicesCreated = 0;
    const BATCH_SIZE = 100;
    for (let i = 0; i < rowsToCreate.length; i += BATCH_SIZE) {
      const chunk = rowsToCreate.slice(i, i + BATCH_SIZE);
      const res = await this.prisma.fee.createMany({ data: chunk });
      invoicesCreated += res.count;
    }

    await this.cache.delByPrefix('fees:');

    const affectedSchoolIds = Array.from(
      new Set(students.map((s) => s.schoolId)),
    );
    if (this.notificationsService && affectedSchoolIds.length > 0 && invoicesCreated > 0) {
      const admins = await this.prisma.user.findMany({
        where: {
          schoolId: { in: affectedSchoolIds },
          role: Role.SCHOOL_ADMIN,
          isActive: true,
        },
        select: { id: true, schoolId: true },
      });

      await Promise.all(
        admins.map((admin) =>
          this.notificationsService!
            .create({
              userId: admin.id,
              schoolId: admin.schoolId || undefined,
              title: `Monthly Fee Invoices Generated (${monthKey})`,
              message: `${invoicesCreated} student monthly fee invoices (${monthKey}) auto-generate ho gaye hain.`,
              type: 'FEE',
            })
            .catch(() => undefined),
        ),
      );
    }

    this.logger.log(
      `Monthly fee invoice job (${monthKey}) complete: created=${invoicesCreated}, skipped=${alreadyBilledSet.size}`,
    );

    return {
      month: monthKey,
      invoicesCreated,
      skippedExisting: alreadyBilledSet.size,
    };
  }
}
