import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PaginatedResult, PaginationDto, normalizePagination } from '../common/utils/pagination.dto';

@Injectable()
export class NotificationsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Create a notification for a single user
   */
  async create(data: {
    userId: string;
    title: string;
    message: string;
    type?: string;
    schoolId?: string;
  }) {
    return this.prisma.notification.create({
      data: {
        userId: data.userId,
        title: data.title,
        message: data.message,
        type: data.type || 'ANNOUNCEMENT',
        schoolId: data.schoolId,
      },
    });
  }

  /**
   * Find unread notifications for a user (paginated, max 50)
   */
  async findAllUnread(
    userId: string,
    paginationDto?: PaginationDto,
  ): Promise<PaginatedResult<any>> {
    const { page, limit, skip } = normalizePagination(paginationDto, 10);
    const where = {
      userId,
      isRead: false,
    };

    const [data, total] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        skip,
        take: limit,
        select: {
          id: true,
          title: true,
          message: true,
          type: true,
          isRead: true,
          createdAt: true,
        },
        orderBy: {
          createdAt: 'desc',
        },
      }),
      this.prisma.notification.count({ where }),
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
   * Get all notifications for a user (paginated, max 50)
   */
  async findAll(
    userId: string,
    paginationDto?: PaginationDto | number,
  ): Promise<PaginatedResult<any>> {
    const dto =
      typeof paginationDto === 'number' ? { limit: paginationDto } : paginationDto;
    const { page, limit, skip } = normalizePagination(dto, 20);
    const where = { userId };

    const [data, total] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        skip,
        take: limit,
        select: {
          id: true,
          title: true,
          message: true,
          type: true,
          isRead: true,
          createdAt: true,
        },
        orderBy: {
          createdAt: 'desc',
        },
      }),
      this.prisma.notification.count({ where }),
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
   * Mark a notification as read
   */
  async markAsRead(id: string, userId: string) {
    return this.prisma.notification.update({
      where: {
        id,
        userId, // Security: ensure it belongs to the user
      },
      data: {
        isRead: true,
      },
    });
  }

  /**
   * Mark all as read
   */
  async markAllAsRead(userId: string) {
    return this.prisma.notification.updateMany({
      where: {
        userId,
        isRead: false,
      },
      data: {
        isRead: true,
      },
    });
  }
}
