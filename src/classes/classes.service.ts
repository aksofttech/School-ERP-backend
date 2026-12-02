import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateClassDto } from './dto/create-class.dto';
import { UpdateClassDto } from './dto/update-class.dto';
import { PaginatedResult, PaginationDto, normalizePagination } from '../common/utils/pagination.dto';
import { CACHE_TTL, RedisCacheService } from '../common/cache/redis-cache.service';
import { Role } from '@prisma/client';

@Injectable()
export class ClassesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: RedisCacheService,
  ) {}

  /**
   * Create class for a school
   * Only SCHOOL_ADMIN can create classes for their school
   */
  async create(
    createClassDto: CreateClassDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (currentUser.role !== Role.SCHOOL_ADMIN) {
      throw new ForbiddenException('Only SCHOOL_ADMIN can create classes');
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException(
        'School admin must be associated with a school',
      );
    }

    const { name } = createClassDto;

    // Check for duplicate class name in the same school
    const existingClass = await this.prisma.class.findFirst({
      where: {
        name,
        schoolId: currentUser.schoolId,
      },
      select: { id: true },
    });

    if (existingClass) {
      throw new ConflictException(
        `Class with name "${name}" already exists in your school`,
      );
    }

    // Create class
    const newClass = await this.prisma.class.create({
      data: {
        name,
        schoolId: currentUser.schoolId,
      },
      select: {
        id: true,
        name: true,
        schoolId: true,
        createdAt: true,
        sections: {
          orderBy: { name: 'asc' },
          select: { id: true, name: true },
        },
        _count: {
          select: {
            students: true,
            sections: true,
          },
        },
      },
    });

    await Promise.all([
      this.cache.delByPrefix(`classes:school:${currentUser.schoolId}:`),
      this.cache.delByPrefix(`dashboard:`),
    ]);

    return newClass;
  }

  /**
   * List classes for the school with mandatory pagination (max 50 items per page) and Redis cache
   */
  async findAll(
    currentUser: {
      userId: string;
      role: Role;
      schoolId?: string;
    },
    paginationDto?: PaginationDto,
  ): Promise<PaginatedResult<any>> {
    if (
      currentUser.role !== Role.SCHOOL_ADMIN &&
      currentUser.role !== Role.TEACHER &&
      currentUser.role !== Role.SUPER_ADMIN
    ) {
      throw new ForbiddenException('Insufficient permissions to list classes');
    }

    if (!currentUser.schoolId && currentUser.role !== Role.SUPER_ADMIN) {
      throw new ForbiddenException('User must be associated with a school');
    }

    const { page, limit, skip } = normalizePagination(paginationDto, 50);
    const cacheKey = `classes:school:${currentUser.schoolId || 'all'}:p${page}:l${limit}`;

    return this.cache.getOrSet(
      cacheKey,
      async () => {
        const where = currentUser.schoolId ? { schoolId: currentUser.schoolId } : {};

        const [classes, total] = await Promise.all([
          this.prisma.class.findMany({
            where,
            skip,
            take: limit,
            orderBy: { name: 'asc' },
            select: {
              id: true,
              name: true,
              schoolId: true,
              createdAt: true,
              sections: {
                orderBy: { name: 'asc' },
                select: {
                  id: true,
                  name: true,
                  classId: true,
                  _count: {
                    select: {
                      students: true,
                    },
                  },
                },
              },
              _count: {
                select: {
                  students: true,
                  sections: true,
                  exams: true,
                },
              },
            },
          }),
          this.prisma.class.count({ where }),
        ]);

        // Helper for natural school grade ordering within the page
        const getGradeWeight = (name: string): number => {
          const lower = (name || '').toLowerCase().replace('class', '').trim();
          if (lower.includes('nursery')) return 1;
          if (lower.includes('lkg') || lower.includes('l.k.g')) return 2;
          if (lower.includes('ukg') || lower.includes('u.k.g') || lower.includes('kg')) return 3;
          if (lower.includes('prep')) return 4;
          const numMatch = lower.match(/\d+/);
          if (numMatch) {
            return 10 + parseInt(numMatch[0], 10);
          }
          return 999;
        };

        const sortedData = classes.sort((a, b) => getGradeWeight(a.name) - getGradeWeight(b.name));

        return {
          data: sortedData,
          meta: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit),
          },
        };
      },
      CACHE_TTL.LIST_SECONDS,
    );
  }

  /**
   * Get class by ID with sections
   */
  async findOne(
    id: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (currentUser.role !== Role.SCHOOL_ADMIN) {
      throw new ForbiddenException('Only SCHOOL_ADMIN can view classes');
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException(
        'School admin must be associated with a school',
      );
    }

    const classEntity = await this.prisma.class.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        schoolId: true,
        createdAt: true,
        sections: {
          orderBy: { name: 'asc' },
          select: {
            id: true,
            name: true,
            _count: {
              select: {
                students: true,
              },
            },
          },
        },
        students: {
          select: {
            id: true,
            rollNumber: true,
            user: {
              select: {
                firstName: true,
                lastName: true,
                email: true,
              },
            },
          },
          orderBy: { rollNumber: 'asc' },
          take: 50,
        },
        _count: {
          select: {
            students: true,
            sections: true,
            exams: true,
          },
        },
      },
    });

    if (!classEntity) {
      throw new NotFoundException(`Class with ID ${id} not found`);
    }

    // Verify the class belongs to the school admin's school
    if (classEntity.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only access classes from your school',
      );
    }

    return classEntity;
  }

  /**
   * Update class
   */
  async update(
    id: string,
    updateClassDto: UpdateClassDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (currentUser.role !== Role.SCHOOL_ADMIN) {
      throw new ForbiddenException('Only SCHOOL_ADMIN can update classes');
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException(
        'School admin must be associated with a school',
      );
    }

    const classEntity = await this.prisma.class.findUnique({
      where: { id },
    });

    if (!classEntity) {
      throw new NotFoundException(`Class with ID ${id} not found`);
    }

    // Verify the class belongs to the school admin's school
    if (classEntity.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only update classes from your school',
      );
    }

    // If name is being updated, check for duplicates
    if (updateClassDto.name && updateClassDto.name !== classEntity.name) {
      const existingClass = await this.prisma.class.findFirst({
        where: {
          name: updateClassDto.name,
          schoolId: currentUser.schoolId,
          id: { not: id },
        },
      });

      if (existingClass) {
        throw new ConflictException(
          `Class with name "${updateClassDto.name}" already exists in your school`,
        );
      }
    }

    const updatedClass = await this.prisma.class.update({
      where: { id },
      data: updateClassDto,
      select: {
        id: true,
        name: true,
        schoolId: true,
        sections: {
          orderBy: { name: 'asc' },
          select: { id: true, name: true },
        },
        _count: {
          select: {
            students: true,
            sections: true,
          },
        },
      },
    });

    await Promise.all([
      this.cache.delByPrefix(`classes:school:${currentUser.schoolId}:`),
      this.cache.delByPrefix(`sections:class:${id}:`),
      this.cache.delByPrefix(`dashboard:`),
    ]);

    return updatedClass;
  }

  /**
   * Delete class
   * Cannot delete if students exist
   */
  async remove(
    id: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (currentUser.role !== Role.SCHOOL_ADMIN) {
      throw new ForbiddenException('Only SCHOOL_ADMIN can delete classes');
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException(
        'School admin must be associated with a school',
      );
    }

    const classEntity = await this.prisma.class.findUnique({
      where: { id },
      include: {
        _count: {
          select: {
            students: true,
            sections: true,
          },
        },
      },
    });

    if (!classEntity) {
      throw new NotFoundException(`Class with ID ${id} not found`);
    }

    // Verify the class belongs to the school admin's school
    if (classEntity.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only delete classes from your school',
      );
    }

    // Check if students exist
    if (classEntity._count.students > 0) {
      throw new BadRequestException(
        `Cannot delete class. ${classEntity._count.students} student(s) are enrolled in this class`,
      );
    }

    // Delete all sections first (cascade delete)
    if (classEntity._count.sections > 0) {
      await this.prisma.section.deleteMany({
        where: { classId: id },
      });
    }

    // Delete the class
    await this.prisma.class.delete({
      where: { id },
    });

    await Promise.all([
      this.cache.delByPrefix(`classes:school:${currentUser.schoolId}:`),
      this.cache.delByPrefix(`sections:class:${id}:`),
      this.cache.delByPrefix(`dashboard:`),
    ]);

    return {
      message: `Class "${classEntity.name}" has been deleted successfully`,
    };
  }
}
