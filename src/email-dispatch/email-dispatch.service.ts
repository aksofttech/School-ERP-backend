import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { FeeStatus, Role } from '@prisma/client';
import axios from 'axios';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as nodemailer from 'nodemailer';
import { join } from 'path';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { JOB_NAMES, QUEUE_NAMES } from '../queue/queue.constants';
import { QueueService } from '../queue/queue.service';
import { JobProgressSnapshot } from '../queue/queue.types';

export const DEFAULT_EMAIL_DELAY_MS = 500;
const TEMP_EMAIL_DIR = join(process.cwd(), 'uploads', 'temp', 'email-dispatch');

export interface EmailRecipientPayload {
  userId?: string;
  email: string;
  name?: string;
  subject: string;
  text: string;
  html?: string;
  notificationTitle?: string;
  notificationMessage?: string;
  notificationType?: string;
}

export interface QueuedEmailJobPayload {
  schoolId: string;
  requestedByUserId?: string;
  subject: string;
  delayMs: number;
  recipientsFilePath?: string;
  recipients?: EmailRecipientPayload[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

@Injectable()
export class EmailDispatchService {
  private readonly logger = new Logger(EmailDispatchService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly queueService?: QueueService,
    @Optional() private readonly notificationsService?: NotificationsService,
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

  private async persistRecipientsFile(
    recipients: EmailRecipientPayload[],
  ): Promise<string> {
    await fs.promises.mkdir(TEMP_EMAIL_DIR, { recursive: true });
    const filePath = join(
      TEMP_EMAIL_DIR,
      `dispatch-${Date.now()}-${crypto.randomUUID()}.json`,
    );
    await fs.promises.writeFile(filePath, JSON.stringify(recipients), 'utf8');
    return filePath;
  }

  async enqueueFeeReminders(
    currentUser: { userId: string; role: Role; schoolId?: string },
    options?: { onlyOverdue?: boolean; delayMs?: number },
  ) {
    if (!this.queueService) {
      throw new BadRequestException('Queue service is not initialized');
    }

    const schoolId = await this.resolveSchoolId(currentUser);
    const statuses = options?.onlyOverdue
      ? [FeeStatus.OVERDUE]
      : [FeeStatus.PENDING, FeeStatus.OVERDUE];

    const pendingFees = await this.prisma.fee.findMany({
      where: {
        status: { in: statuses },
        student: { schoolId },
      },
      include: {
        student: {
          include: {
            user: { select: { id: true, email: true, firstName: true, lastName: true } },
            parents: {
              include: {
                user: { select: { id: true, email: true, firstName: true, lastName: true } },
              },
            },
          },
        },
      },
    });

    const recipientMap = new Map<string, EmailRecipientPayload>();
    for (const fee of pendingFees) {
      const studentName = `${fee.student.user.firstName} ${fee.student.user.lastName}`;
      const dueStr = new Date(fee.dueDate).toLocaleDateString('en-IN');
      const targets =
        fee.student.parents.length > 0
          ? fee.student.parents.map((p) => p.user)
          : [fee.student.user];

      for (const target of targets) {
        if (!target?.email) continue;
        const key = `${target.email.toLowerCase()}:${fee.studentId}`;
        if (recipientMap.has(key)) continue;

        const amountText = `INR ${Number(fee.amount).toLocaleString('en-IN')}`;
        const msg = `Fee reminder for ${studentName}: ${amountText} (${fee.status}), due date ${dueStr}.`;
        recipientMap.set(key, {
          userId: target.id,
          email: target.email,
          name: `${target.firstName} ${target.lastName}`.trim(),
          subject: `Fee Payment Reminder - ${studentName}`,
          text: `Namaste ${target.firstName},\n\n${msg}\nKripya samay par fee jama karein.`,
          notificationTitle: 'Fee Pending Reminder',
          notificationMessage: msg,
          notificationType: 'FEE',
        });
      }
    }

    const recipients = Array.from(recipientMap.values());
    if (recipients.length === 0) {
      return {
        message: 'Koi pending ya overdue fee reminder nahi mila.',
        totalRecipients: 0,
        jobId: null,
      };
    }

    const recipientsFilePath = await this.persistRecipientsFile(recipients);
    const delayMs = options?.delayMs ?? DEFAULT_EMAIL_DELAY_MS;

    const queued = await this.queueService.enqueue<QueuedEmailJobPayload>(
      QUEUE_NAMES.EMAIL_DISPATCH,
      JOB_NAMES.SEND_FEE_REMINDERS,
      {
        schoolId,
        requestedByUserId: currentUser.userId,
        subject: 'Fee Payment Reminder',
        delayMs,
        recipientsFilePath,
      },
    );

    return {
      message: `${recipients.length} fee reminders background queue mein daal diye gaye hain.`,
      jobId: queued.jobId,
      queue: queued.queue,
      status: queued.status,
      mode: queued.mode,
      totalRecipients: recipients.length,
      delayMs,
    };
  }

  async enqueueBulkAnnouncementEmail(
    dto: {
      subject: string;
      message: string;
      audience?: 'ALL_PARENTS' | 'ALL_TEACHERS' | 'ALL_STUDENTS';
      emails?: string[];
      delayMs?: number;
    },
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (!this.queueService) {
      throw new BadRequestException('Queue service is not initialized');
    }

    const schoolId = await this.resolveSchoolId(currentUser);
    const recipients: EmailRecipientPayload[] = [];

    if (dto.emails && dto.emails.length > 0) {
      for (const rawEmail of dto.emails) {
        const email = rawEmail.trim();
        if (!email) continue;
        recipients.push({
          email,
          subject: dto.subject,
          text: dto.message,
        });
      }
    } else {
      const roleFilter =
        dto.audience === 'ALL_TEACHERS'
          ? Role.TEACHER
          : dto.audience === 'ALL_STUDENTS'
          ? Role.STUDENT
          : Role.PARENT;

      const users = await this.prisma.user.findMany({
        where: { schoolId, role: roleFilter, isActive: true },
        select: { id: true, email: true, firstName: true, lastName: true },
      });

      for (const u of users) {
        recipients.push({
          userId: u.id,
          email: u.email,
          name: `${u.firstName} ${u.lastName}`.trim(),
          subject: dto.subject,
          text: dto.message,
          notificationTitle: dto.subject,
          notificationMessage: dto.message,
          notificationType: 'ANNOUNCEMENT',
        });
      }
    }

    if (recipients.length === 0) {
      return {
        message: 'Is audience mein koi active recipient nahi mila.',
        totalRecipients: 0,
        jobId: null,
      };
    }

    const recipientsFilePath = await this.persistRecipientsFile(recipients);
    const delayMs = dto.delayMs ?? DEFAULT_EMAIL_DELAY_MS;

    const queued = await this.queueService.enqueue<QueuedEmailJobPayload>(
      QUEUE_NAMES.EMAIL_DISPATCH,
      JOB_NAMES.SEND_BULK_EMAIL,
      {
        schoolId,
        requestedByUserId: currentUser.userId,
        subject: dto.subject,
        delayMs,
        recipientsFilePath,
      },
    );

    return {
      message: `${recipients.length} emails/notifications background queue mein schedule ho gaye.`,
      jobId: queued.jobId,
      queue: queued.queue,
      status: queued.status,
      mode: queued.mode,
      totalRecipients: recipients.length,
      delayMs,
    };
  }

  private createSmtpTransporter(): nodemailer.Transporter | null {
    const host = process.env.SMTP_HOST;
    const user = process.env.SMTP_USER;
    const pass = process.env.SMTP_PASS;
    if (!host || !user || !pass) return null;

    const port = Number(process.env.SMTP_PORT || 587);
    return nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass },
    });
  }

  private async deliverSingleEmail(
    recipient: EmailRecipientPayload,
    transporter: nodemailer.Transporter | null,
  ): Promise<'smtp' | 'resend' | 'in-app-only'> {
    const from = process.env.EMAIL_FROM || process.env.SMTP_FROM || 'noreply@school-erp.local';

    if (process.env.RESEND_API_KEY) {
      await axios.post(
        'https://api.resend.com/emails',
        {
          from,
          to: [recipient.email],
          subject: recipient.subject,
          text: recipient.text,
          ...(recipient.html ? { html: recipient.html } : {}),
        },
        {
          headers: {
            Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
            'Content-Type': 'application/json',
          },
          timeout: 10000,
        },
      );
      return 'resend';
    }

    if (transporter) {
      await transporter.sendMail({
        from,
        to: recipient.email,
        subject: recipient.subject,
        text: recipient.text,
        ...(recipient.html ? { html: recipient.html } : {}),
      });
      return 'smtp';
    }

    return 'in-app-only';
  }

  async processEmailDispatchJob(
    payload: QueuedEmailJobPayload,
    onProgress: (progress: JobProgressSnapshot) => Promise<void>,
  ) {
    const delayMs = Math.max(0, payload.delayMs ?? DEFAULT_EMAIL_DELAY_MS);
    try {
      let recipients: EmailRecipientPayload[] = payload.recipients || [];
      if (payload.recipientsFilePath) {
        const raw = await fs.promises.readFile(payload.recipientsFilePath, 'utf8');
        recipients = JSON.parse(raw);
      }

      if (recipients.length === 0) {
        await onProgress({ percentage: 100, processedRows: 0, totalRows: 0, stage: 'No recipients' });
        return { sentCount: 0, failedCount: 0, totalRecipients: 0 };
      }

      const transporter = this.createSmtpTransporter();
      let sentCount = 0;
      let failedCount = 0;
      let channelUsed: string = 'in-app-only';

      for (let i = 0; i < recipients.length; i += 1) {
        const recipient = recipients[i];
        try {
          channelUsed = await this.deliverSingleEmail(recipient, transporter);

          if (this.notificationsService && recipient.userId) {
            await this.notificationsService
              .create({
                userId: recipient.userId,
                schoolId: payload.schoolId,
                title: recipient.notificationTitle || recipient.subject,
                message: recipient.notificationMessage || recipient.text,
                type: recipient.notificationType || 'ANNOUNCEMENT',
              })
              .catch(() => undefined);
          }

          sentCount += 1;
        } catch (err: any) {
          failedCount += 1;
          this.logger.warn(
            `Email dispatch failed for ${recipient.email}: ${err?.message || 'unknown error'}`,
          );
        }

        const pct = Math.min(99, Math.round(((i + 1) / recipients.length) * 100));
        await onProgress({
          percentage: pct,
          processedRows: i + 1,
          totalRows: recipients.length,
          stage: `Dispatched ${i + 1}/${recipients.length} (${channelUsed})`,
        });

        // Rate-limit guard: wait between outgoing emails to prevent spam-filter throttling
        if (delayMs > 0 && i < recipients.length - 1) {
          await sleep(delayMs);
        }
      }

      if (this.notificationsService && payload.requestedByUserId) {
        await this.notificationsService
          .create({
            userId: payload.requestedByUserId,
            schoolId: payload.schoolId,
            title: `Dispatch Complete: ${payload.subject}`,
            message: `${sentCount}/${recipients.length} reminders/notifications bhej diye gaye (${failedCount} failed).`,
            type: 'SYSTEM',
          })
          .catch(() => undefined);
      }

      await onProgress({
        percentage: 100,
        processedRows: recipients.length,
        totalRows: recipients.length,
        stage: 'Completed',
      });

      return {
        sentCount,
        failedCount,
        totalRecipients: recipients.length,
        channel: channelUsed,
        delayMs,
      };
    } finally {
      if (payload.recipientsFilePath) {
        await fs.promises.unlink(payload.recipientsFilePath).catch(() => undefined);
      }
    }
  }
}
