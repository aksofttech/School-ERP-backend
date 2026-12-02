import {
  Injectable,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateAnnouncementDto } from './dto/create-announcement.dto';
import { UpdateAnnouncementDto } from './dto/update-announcement.dto';
import { PaginatedResult, normalizePagination } from '../../common/utils/pagination.dto';
import { Role } from '@prisma/client';

@Injectable()
export class AnnouncementsService {
  constructor(private readonly prisma: PrismaService) {}

  async create(
    createAnnouncementDto: CreateAnnouncementDto,
    currentUser: {
      userId: string;
      firstName: string;
      lastName: string;
      role: Role;
      schoolId?: string;
    },
  ) {
    if (
      currentUser.role !== Role.SCHOOL_ADMIN &&
      currentUser.role !== Role.TEACHER
    ) {
      throw new ForbiddenException(
        'Only admins and teachers can create announcements',
      );
    }

    const { classId, ...data } = createAnnouncementDto;

    if (classId) {
      const classEntity = await this.prisma.class.findUnique({
        where: { id: classId },
        select: { id: true, schoolId: true },
      });

      if (!classEntity) {
        throw new NotFoundException(`Class with ID ${classId} not found`);
      }

      if (currentUser.schoolId && classEntity.schoolId !== currentUser.schoolId) {
        throw new ForbiddenException(
          'Access denied. You can only create announcements for classes in your school',
        );
      }
    }

    return this.prisma.announcement.create({
      data: {
        ...data,
        classId,
        authorId: currentUser.userId,
        authorName: `${currentUser.firstName} ${currentUser.lastName}`,
      },
    });
  }

  async findAll(query: {
    classId?: string;
    allSchool?: boolean;
    page?: number;
    limit?: number;
  }): Promise<PaginatedResult<any>> {
    const { classId, allSchool } = query;
    const { page, limit, skip } = normalizePagination(query, 20);
    const where: any = {};

    if (allSchool !== undefined) {
      where.allSchool = allSchool;
    }

    if (classId) {
      where.OR = [{ classId }, { allSchool: true }];
    }

    const [data, total] = await Promise.all([
      this.prisma.announcement.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          title: true,
          content: true,
          type: true,
          priority: true,
          allSchool: true,
          classId: true,
          attachment: true,
          expiresAt: true,
          authorId: true,
          authorName: true,
          createdAt: true,
          class: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      }),
      this.prisma.announcement.count({ where }),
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
    const announcement = await this.prisma.announcement.findUnique({
      where: { id },
      include: {
        class: true,
      },
    });

    if (!announcement) {
      throw new NotFoundException(`Announcement with ID ${id} not found`);
    }

    return announcement;
  }

  async update(id: string, updateAnnouncementDto: UpdateAnnouncementDto) {
    await this.findOne(id);

    if (updateAnnouncementDto.classId) {
      const classEntity = await this.prisma.class.findUnique({
        where: { id: updateAnnouncementDto.classId },
        select: { id: true },
      });
      if (!classEntity) {
        throw new NotFoundException(
          `Class with ID ${updateAnnouncementDto.classId} not found`,
        );
      }
    }

    return this.prisma.announcement.update({
      where: { id },
      data: updateAnnouncementDto,
    });
  }

  async remove(id: string) {
    await this.findOne(id);

    await this.prisma.announcement.delete({
      where: { id },
    });

    return { message: 'Announcement deleted successfully' };
  }
}
