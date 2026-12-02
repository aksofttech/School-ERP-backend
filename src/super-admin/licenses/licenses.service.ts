import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginatedResult, PaginationDto, normalizePagination } from '../../common/utils/pagination.dto';

const LICENSE_SELECT = {
  id: true,
  name: true,
  key: true,
  plan: true,
  seats: true,
  totalSeats: true,
  status: true,
  expiry: true,
  autoRenew: true,
  icon: true,
  color: true,
  cost: true,
  vendor: true,
  createdAt: true,
  updatedAt: true,
} as const;

@Injectable()
export class LicensesService {
  constructor(private readonly prisma: PrismaService) {}

  async findAll(
    search?: string,
    plan?: string,
    paginationDto?: PaginationDto,
  ): Promise<PaginatedResult<any>> {
    const { page, limit, skip } = normalizePagination(paginationDto, 20);
    const where: any = {};

    if (search && search.trim()) {
      const q = search.trim();
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { key: { contains: q, mode: 'insensitive' } },
        { plan: { contains: q, mode: 'insensitive' } },
      ];
    }

    if (plan && plan !== 'All Assets') {
      where.plan = { contains: plan, mode: 'insensitive' };
    }

    const [data, total] = await Promise.all([
      this.prisma.license.findMany({
        where,
        skip,
        take: limit,
        select: LICENSE_SELECT,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.license.count({ where }),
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

  async findOne(id: string) {
    const license = await this.prisma.license.findUnique({
      where: { id },
      select: LICENSE_SELECT,
    });
    if (!license) {
      throw new NotFoundException(`License with ID ${id} not found`);
    }
    return license;
  }

  async create(data: {
    name: string;
    key?: string;
    plan: string;
    seats?: number;
    totalSeats?: number;
    status?: string;
    expiry?: string;
    autoRenew?: boolean;
    icon?: string;
    color?: string;
    cost?: string;
    vendor?: string;
  }) {
    const id = `lic_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const generatedKey =
      data.key ||
      `LIC-${Math.random().toString(36).substring(2, 6).toUpperCase()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}-2027`;
    const initials = (data.name || 'LC').slice(0, 2).toUpperCase();
    const cost = data.cost
      ? data.cost.startsWith('₹')
        ? data.cost
        : `₹${data.cost}`
      : '₹3,000';

    return this.prisma.license.create({
      data: {
        id,
        name: data.name,
        key: generatedKey,
        plan: data.plan || 'Enterprise',
        seats: Number(data.seats) || 0,
        totalSeats: Number(data.totalSeats) || 100,
        status: data.status || 'Active',
        expiry: data.expiry || 'Dec 31, 2027',
        autoRenew: data.autoRenew !== undefined ? Boolean(data.autoRenew) : true,
        icon: data.icon || initials,
        color: data.color || 'indigo',
        cost,
        vendor: data.vendor || 'Third-Party Vendor',
      },
      select: LICENSE_SELECT,
    });
  }

  async update(
    id: string,
    data: {
      name?: string;
      plan?: string;
      seats?: number;
      totalSeats?: number;
      status?: string;
      expiry?: string;
      autoRenew?: boolean;
      cost?: string;
      vendor?: string;
    },
  ) {
    const existing = await this.findOne(id);

    const updatedName = data.name !== undefined ? data.name : existing.name;
    const updatedPlan = data.plan !== undefined ? data.plan : existing.plan;
    const updatedSeats =
      data.seats !== undefined ? Number(data.seats) : existing.seats;
    const updatedTotalSeats =
      data.totalSeats !== undefined
        ? Number(data.totalSeats)
        : existing.totalSeats;
    const updatedStatus =
      data.status !== undefined ? data.status : existing.status;
    const updatedExpiry =
      data.expiry !== undefined ? data.expiry : existing.expiry;
    const updatedAutoRenew =
      data.autoRenew !== undefined
        ? Boolean(data.autoRenew)
        : existing.autoRenew;
    const updatedCost = data.cost !== undefined ? data.cost : existing.cost;
    const updatedVendor =
      data.vendor !== undefined ? data.vendor : existing.vendor;

    return this.prisma.license.update({
      where: { id },
      data: {
        name: updatedName,
        plan: updatedPlan,
        seats: updatedSeats,
        totalSeats: updatedTotalSeats,
        status: updatedStatus,
        expiry: updatedExpiry,
        autoRenew: updatedAutoRenew,
        cost: updatedCost,
        vendor: updatedVendor,
      },
      select: LICENSE_SELECT,
    });
  }

  async renew(id: string) {
    await this.findOne(id);

    const nextYear = new Date();
    nextYear.setFullYear(nextYear.getFullYear() + 1);
    const formattedExpiry = nextYear.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });

    return this.prisma.license.update({
      where: { id },
      data: {
        status: 'Active',
        expiry: formattedExpiry,
        autoRenew: true,
      },
      select: LICENSE_SELECT,
    });
  }

  async remove(id: string) {
    await this.findOne(id);
    await this.prisma.license.delete({
      where: { id },
    });
    return { success: true, message: `License ${id} deleted successfully` };
  }

  async getStats() {
    const [total, active, expiring, seatStats] = await Promise.all([
      this.prisma.license.count(),
      this.prisma.license.count({ where: { status: 'Active' } }),
      this.prisma.license.count({ where: { status: 'Expiring Soon' } }),
      this.prisma.license.aggregate({
        _sum: { seats: true, totalSeats: true },
      }),
    ]);

    const totalSeats = seatStats._sum.totalSeats || 0;
    const totalUsed = seatStats._sum.seats || 0;
    const avgUtilization =
      total > 0 && totalSeats > 0 ? Math.round((totalUsed / totalSeats) * 100) : 0;

    return {
      total,
      active,
      expiring,
      avgUtilization,
    };
  }
}
