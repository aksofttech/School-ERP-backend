import { Injectable, NotFoundException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PaginationDto, normalizePagination } from '../common/utils/pagination.dto';
import { Role } from '@prisma/client';

export interface ListPayrollParams {
  month?: string;
  status?: string;
  search?: string;
  page?: number;
  limit?: number;
}

export interface DisburseSalaryDto {
  id?: string;
  staffId?: string;
  basicSalary?: number;
  allowances?: number;
  deductions?: number;
  netSalary?: number;
  month?: string;
  paymentMethod?: string;
  transactionId?: string;
  remarks?: string;
  status?: string;
}

@Injectable()
export class PayrollService {
  constructor(private readonly prisma: PrismaService) {}

  private async getEffectiveSchoolId(currentUser: { userId: string; role: Role; schoolId?: string | null }): Promise<string> {
    if (currentUser.schoolId) {
      return currentUser.schoolId;
    }
    // Fallback for SUPER_ADMIN or missing schoolId
    const firstSchool = await this.prisma.school.findFirst({
      select: { id: true },
    });
    if (!firstSchool) {
      throw new BadRequestException('No school found in database');
    }
    return firstSchool.id;
  }

  async getPayrollDashboard(
    currentUser: { userId: string; role: Role; schoolId?: string | null },
    params: ListPayrollParams = {},
  ) {
    const schoolId = await this.getEffectiveSchoolId(currentUser);
    const { page, limit, skip } = normalizePagination(params, 20);

    const whereClause: any = { schoolId };

    if (params.month && params.month !== 'all') {
      whereClause.month = params.month;
    }

    if (params.status && params.status !== 'all') {
      whereClause.status = params.status.toUpperCase();
    }

    if (params.search && params.search.trim()) {
      const q = params.search.trim();
      whereClause.OR = [
        { transactionId: { contains: q, mode: 'insensitive' } },
        { remarks: { contains: q, mode: 'insensitive' } },
        { staff: { firstName: { contains: q, mode: 'insensitive' } } },
        { staff: { lastName: { contains: q, mode: 'insensitive' } } },
        { staff: { email: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const statsWhere: any = {
      schoolId,
      ...(params.month && params.month !== 'all' ? { month: params.month } : {}),
    };

    const [payments, totalPayments, groupedStats, staffCount, allMonthsRaw] = await Promise.all([
      this.prisma.staffPayment.findMany({
        where: whereClause,
        skip,
        take: limit,
        select: {
          id: true,
          basicSalary: true,
          allowances: true,
          deductions: true,
          netSalary: true,
          month: true,
          paymentDate: true,
          status: true,
          paymentMethod: true,
          transactionId: true,
          remarks: true,
          staffId: true,
          schoolId: true,
          createdAt: true,
          updatedAt: true,
          staff: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true,
              role: true,
              phone: true,
              teacher: {
                select: {
                  qualification: true,
                  experience: true,
                },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.staffPayment.count({ where: whereClause }),
      this.prisma.staffPayment.groupBy({
        by: ['status'],
        where: statsWhere,
        _sum: { netSalary: true },
        _count: { _all: true },
      }),
      this.prisma.user.count({
        where: {
          schoolId,
          role: { in: [Role.TEACHER, Role.SCHOOL_ADMIN] },
        },
      }),
      this.prisma.staffPayment.findMany({
        where: { schoolId },
        select: { month: true },
        distinct: ['month'],
        orderBy: { createdAt: 'desc' },
        take: 24,
      }),
    ]);

    let totalPaid = 0;
    let totalPending = 0;
    let paidCount = 0;
    let pendingCount = 0;

    for (const row of groupedStats) {
      const amount = row._sum.netSalary || 0;
      if (row.status === 'PAID') {
        totalPaid += amount;
        paidCount += row._count._all;
      } else if (row.status === 'PENDING') {
        totalPending += amount;
        pendingCount += row._count._all;
      }
    }
    const totalPayroll = totalPaid + totalPending;

    const availableMonths = allMonthsRaw.map((m) => m.month);

    return {
      payments,
      data: payments,
      meta: {
        page,
        limit,
        total: totalPayments,
        totalPages: Math.ceil(totalPayments / limit),
      },
      stats: {
        totalPayroll,
        totalPaid,
        totalPending,
        paidCount,
        pendingCount,
        totalStaff: staffCount,
      },
      availableMonths: availableMonths.length > 0 ? availableMonths : ['October 2026', 'September 2026'],
    };
  }

  async getStaffList(
    currentUser: { userId: string; role: Role; schoolId?: string | null },
    paginationDto?: PaginationDto,
  ) {
    const schoolId = await this.getEffectiveSchoolId(currentUser);
    const { page, limit, skip } = normalizePagination(paginationDto, 50);

    const where = {
      schoolId,
      role: { in: [Role.TEACHER, Role.SCHOOL_ADMIN] },
    };

    const [staffMembers, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        skip,
        take: limit,
        orderBy: { firstName: 'asc' },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          role: true,
          phone: true,
          teacher: {
            select: {
              qualification: true,
              experience: true,
            },
          },
          staffPayments: {
            take: 1,
            orderBy: { createdAt: 'desc' },
            select: {
              basicSalary: true,
              allowances: true,
              deductions: true,
              netSalary: true,
            },
          },
        },
      }),
      this.prisma.user.count({ where }),
    ]);

    const data = staffMembers.map((s) => {
      const lastPayment = s.staffPayments[0];
      return {
        id: s.id,
        name: `${s.firstName} ${s.lastName}`.trim(),
        email: s.email,
        role: s.role,
        phone: s.phone,
        qualification: s.teacher?.qualification || (s.role === Role.SCHOOL_ADMIN ? 'Management' : 'Staff'),
        defaultBasic: lastPayment?.basicSalary || 40000,
        defaultAllowances: lastPayment?.allowances || 4000,
        defaultDeductions: lastPayment?.deductions || 2000,
      };
    });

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

  async disburseOrSave(
    currentUser: { userId: string; role: Role; schoolId?: string | null },
    dto: DisburseSalaryDto,
  ) {
    const schoolId = await this.getEffectiveSchoolId(currentUser);

    // If ID is provided, this is an update / disbursal of an existing payment
    if (dto.id) {
      const existing = await this.prisma.staffPayment.findUnique({
        where: { id: dto.id },
      });

      if (!existing || existing.schoolId !== schoolId) {
        throw new NotFoundException('Payment record not found');
      }

      const updated = await this.prisma.staffPayment.update({
        where: { id: dto.id },
        data: {
          status: dto.status || 'PAID',
          paymentDate: dto.status === 'PENDING' ? null : (existing.paymentDate || new Date()),
          paymentMethod: dto.paymentMethod || existing.paymentMethod,
          transactionId: dto.transactionId || existing.transactionId || `TXN-${Date.now()}`,
          remarks: dto.remarks !== undefined ? dto.remarks : existing.remarks,
        },
        include: {
          staff: {
            select: {
              firstName: true,
              lastName: true,
              email: true,
              role: true,
            },
          },
        },
      });

      return updated;
    }

    // Creating a new salary record
    if (!dto.staffId) {
      throw new BadRequestException('Staff ID is required');
    }

    const staffUser = await this.prisma.user.findUnique({
      where: { id: dto.staffId },
    });

    if (!staffUser || staffUser.schoolId !== schoolId) {
      throw new BadRequestException('Staff member does not belong to this school');
    }

    const basicSalary = Number(dto.basicSalary) || 0;
    const allowances = Number(dto.allowances) || 0;
    const deductions = Number(dto.deductions) || 0;
    const netSalary = basicSalary + allowances - deductions;
    const month = dto.month || 'October 2026';
    const status = dto.status || 'PAID';
    const isPaid = status === 'PAID';

    const created = await this.prisma.staffPayment.create({
      data: {
        schoolId,
        staffId: dto.staffId,
        basicSalary,
        allowances,
        deductions,
        netSalary,
        month,
        status,
        paymentDate: isPaid ? new Date() : null,
        paymentMethod: dto.paymentMethod || 'Bank Transfer',
        transactionId: isPaid ? (dto.transactionId || `TXN-${Date.now()}`) : null,
        remarks: dto.remarks || `Salary for ${month}`,
      },
      include: {
        staff: {
          select: {
            firstName: true,
            lastName: true,
            email: true,
            role: true,
          },
        },
      },
    });

    return created;
  }
}
