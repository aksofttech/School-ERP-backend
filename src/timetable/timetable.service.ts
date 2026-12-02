import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateTimetableDto } from './dto/create-timetable.dto';
import { CreateWeeklyTimetableDto } from './dto/create-weekly-timetable.dto';
import { UpdateTimetableDto } from './dto/update-timetable.dto';
import { ViewTimetableDto } from './dto/view-timetable.dto';
import { PaginationDto, normalizePagination } from '../common/utils/pagination.dto';
import { CACHE_TTL, RedisCacheService } from '../common/cache/redis-cache.service';
import { Role, DayOfWeek } from '@prisma/client';

@Injectable()
export class TimetableService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: RedisCacheService,
  ) {}

  private async getEffectiveSchoolId(currentUser: { userId: string; role: Role; schoolId?: string }): Promise<string> {
    if (currentUser.schoolId) {
      return currentUser.schoolId;
    }
    const school = await this.prisma.school.findFirst({ select: { id: true } });
    if (!school) {
      throw new BadRequestException('No school found in database');
    }
    return school.id;
  }

  /**
   * Convert time string (HH:mm) to minutes for comparison
   */
  private timeToMinutes(time: string): number {
    const [hours, minutes] = time.split(':').map(Number);
    return hours * 60 + minutes;
  }

  /**
   * Check if two time slots overlap
   */
  private timeSlotsOverlap(
    start1: string,
    end1: string,
    start2: string,
    end2: string,
  ): boolean {
    const start1Min = this.timeToMinutes(start1);
    const end1Min = this.timeToMinutes(end1);
    const start2Min = this.timeToMinutes(start2);
    const end2Min = this.timeToMinutes(end2);

    return start1Min < end2Min && start2Min < end1Min;
  }

  /**
   * Detect teacher clash (same teacher at overlapping times on same day)
   */
  private async detectTeacherClash(
    teacherId: string,
    day: DayOfWeek,
    startTime: string,
    endTime: string,
    excludeTimetableId?: string,
  ): Promise<{ hasClash: boolean; conflictingEntry?: any }> {
    const where: any = {
      teacherId,
      day,
    };

    if (excludeTimetableId) {
      where.id = { not: excludeTimetableId };
    }

    const existingEntries = await this.prisma.timetable.findMany({
      where,
      include: {
        class: {
          select: {
            id: true,
            name: true,
          },
        },
        subject: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    for (const entry of existingEntries) {
      if (
        this.timeSlotsOverlap(
          startTime,
          endTime,
          entry.startTime,
          entry.endTime,
        )
      ) {
        return {
          hasClash: true,
          conflictingEntry: entry,
        };
      }
    }

    return { hasClash: false };
  }

  /**
   * Create single timetable entry
   * Only SCHOOL_ADMIN can create
   */
  async create(
    createTimetableDto: CreateTimetableDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (
      currentUser.role !== Role.SCHOOL_ADMIN &&
      currentUser.role !== Role.SUPER_ADMIN &&
      currentUser.role !== Role.TEACHER
    ) {
      throw new ForbiddenException('Only staff or admins can create timetable');
    }

    const schoolId = await this.getEffectiveSchoolId(currentUser);

    let { classId, day, startTime, endTime, subjectId, teacherId, room } =
      createTimetableDto;

    if (!teacherId && currentUser.role === Role.TEACHER) {
      const teacherObj = await this.prisma.teacher.findFirst({
        where: { userId: currentUser.userId },
      });
      if (teacherObj) {
        teacherId = teacherObj.id;
      }
    }

    if (!teacherId) {
      throw new BadRequestException('Teacher is required');
    }

    // Validate time range
    if (this.timeToMinutes(startTime) >= this.timeToMinutes(endTime)) {
      throw new BadRequestException('startTime must be before endTime');
    }

    // Verify class exists and belongs to school
    const classEntity = await this.prisma.class.findUnique({
      where: { id: classId },
    });

    if (!classEntity) {
      throw new NotFoundException(`Class with ID ${classId} not found`);
    }

    if (classEntity.schoolId !== schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only create timetable for classes in your school',
      );
    }

    // Verify subject exists and belongs to school
    const subject = await this.prisma.subject.findUnique({
      where: { id: subjectId },
    });

    if (!subject) {
      throw new NotFoundException(`Subject with ID ${subjectId} not found`);
    }

    if (subject.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException('Subject must belong to the same school');
    }

    // Verify teacher exists and belongs to school
    const teacher = await this.prisma.teacher.findUnique({
      where: { id: teacherId },
    });

    if (!teacher) {
      throw new NotFoundException(`Teacher with ID ${teacherId} not found`);
    }

    if (teacher.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException('Teacher must belong to the same school');
    }

    // Verify teacher is assigned to the subject
    if (subject.teacherId !== teacherId) {
      throw new BadRequestException('Teacher is not assigned to this subject');
    }

    // Detect teacher clash
    const clashCheck = await this.detectTeacherClash(
      teacherId,
      day,
      startTime,
      endTime,
    );

    if (clashCheck.hasClash) {
      throw new ConflictException(
        `Teacher clash detected! Teacher is already assigned to ${clashCheck.conflictingEntry.subject.name} in ${clashCheck.conflictingEntry.class.name} at ${clashCheck.conflictingEntry.startTime}-${clashCheck.conflictingEntry.endTime} on ${day}`,
      );
    }

    // Create timetable entry
    const timetable = await this.prisma.timetable.create({
      data: {
        classId,
        day,
        startTime,
        endTime,
        subjectId,
        teacherId,
        room: room || null,
      },
      include: {
        class: {
          select: {
            id: true,
            name: true,
          },
        },
        subject: {
          select: {
            id: true,
            name: true,
            code: true,
          },
        },
        teacher: {
          include: {
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        },
      },
    });

    await this.cache.delByPrefix('timetable:');

    return timetable;
  }

  /**
   * Create weekly timetable (bulk)
   * Only SCHOOL_ADMIN can create
   */
  async createWeekly(
    createWeeklyTimetableDto: CreateWeeklyTimetableDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (currentUser.role !== Role.SCHOOL_ADMIN) {
      throw new ForbiddenException('Only SCHOOL_ADMIN can create timetable');
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException(
        'School admin must be associated with a school',
      );
    }

    const { classId, entries } = createWeeklyTimetableDto;

    // Verify class exists and belongs to school
    const classEntity = await this.prisma.class.findUnique({
      where: { id: classId },
    });

    if (!classEntity) {
      throw new NotFoundException(`Class with ID ${classId} not found`);
    }

    if (classEntity.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only create timetable for classes in your school',
      );
    }

    // Validate all entries have the same classId
    const invalidEntries = entries.filter((e) => e.classId !== classId);
    if (invalidEntries.length > 0) {
      throw new BadRequestException(
        'All entries must belong to the same class',
      );
    }

    // Batch fetch subjects, teachers, and existing schedule entries (3 queries instead of 3*N)
    const subjectIds = [...new Set(entries.map((e) => e.subjectId))];
    const teacherIds = [...new Set(entries.map((e) => e.teacherId))];
    const daysInPayload = [...new Set(entries.map((e) => e.day))];

    const [subjectsList, teachersList, existingTeacherEntries] = await Promise.all([
      this.prisma.subject.findMany({
        where: { id: { in: subjectIds } },
        select: { id: true, name: true, schoolId: true, teacherId: true },
      }),
      this.prisma.teacher.findMany({
        where: { id: { in: teacherIds } },
        select: { id: true, schoolId: true },
      }),
      this.prisma.timetable.findMany({
        where: {
          teacherId: { in: teacherIds },
          day: { in: daysInPayload },
        },
        select: {
          id: true,
          teacherId: true,
          day: true,
          startTime: true,
          endTime: true,
          class: { select: { id: true, name: true } },
          subject: { select: { id: true, name: true } },
        },
      }),
    ]);

    const subjectMap = new Map(subjectsList.map((s) => [s.id, s]));
    const teacherMap = new Map(teachersList.map((t) => [t.id, t]));
    const teacherScheduleMap = new Map<string, typeof existingTeacherEntries>();
    for (const existing of existingTeacherEntries) {
      const list = teacherScheduleMap.get(existing.teacherId) || [];
      list.push(existing);
      teacherScheduleMap.set(existing.teacherId, list);
    }

    // Validate and check for clashes in memory
    const clashErrors: string[] = [];

    for (const entry of entries) {
      if (
        this.timeToMinutes(entry.startTime) >= this.timeToMinutes(entry.endTime)
      ) {
        clashErrors.push(
          `Invalid time range for ${entry.day}: startTime must be before endTime`,
        );
        continue;
      }

      const subject = subjectMap.get(entry.subjectId);
      if (!subject || subject.schoolId !== currentUser.schoolId) {
        clashErrors.push(`Subject ${entry.subjectId} not found or invalid`);
        continue;
      }

      const teacher = teacherMap.get(entry.teacherId);
      if (!teacher || teacher.schoolId !== currentUser.schoolId) {
        clashErrors.push(`Teacher ${entry.teacherId} not found or invalid`);
        continue;
      }

      if (subject.teacherId !== entry.teacherId) {
        clashErrors.push(
          `Teacher is not assigned to subject ${subject.name} on ${entry.day}`,
        );
        continue;
      }

      const existingForTeacher = teacherScheduleMap.get(entry.teacherId) || [];
      const conflictingEntry = existingForTeacher.find(
        (ex) =>
          ex.day === entry.day &&
          this.timeSlotsOverlap(entry.startTime, entry.endTime, ex.startTime, ex.endTime),
      );

      if (conflictingEntry) {
        clashErrors.push(
          `Teacher clash on ${entry.day} at ${entry.startTime}-${entry.endTime}: Teacher is already assigned to ${conflictingEntry.subject.name} in ${conflictingEntry.class.name}`,
        );
      } else {
        existingForTeacher.push({
          id: 'pending',
          teacherId: entry.teacherId,
          day: entry.day,
          startTime: entry.startTime,
          endTime: entry.endTime,
          class: { id: classEntity.id, name: classEntity.name },
          subject: { id: subject.id, name: subject.name },
        });
        teacherScheduleMap.set(entry.teacherId, existingForTeacher);
      }
    }

    if (clashErrors.length > 0) {
      throw new ConflictException({
        message: 'Validation errors and clashes detected',
        errors: clashErrors,
      });
    }

    // Create all entries cleanly in batch transaction
    const createdResult = await this.prisma.$transaction(async (tx) => {
      const insertResult = await tx.timetable.createMany({
        data: entries.map((entry) => ({
          classId: entry.classId,
          day: entry.day,
          startTime: entry.startTime,
          endTime: entry.endTime,
          subjectId: entry.subjectId,
          teacherId: entry.teacherId,
          room: entry.room || null,
        })),
      });

      return {
        message: `Weekly timetable created with ${insertResult.count} entries`,
        class: {
          id: classEntity.id,
          name: classEntity.name,
        },
        count: insertResult.count,
      };
    });

    await this.cache.delByPrefix('timetable:');

    return createdResult;
  }

  /**
   * Get weekly timetable per class (paginated max 50, cached 10 min)
   */
  async findByClass(
    classId: string,
    viewTimetableDto: ViewTimetableDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    const classEntity = await this.prisma.class.findUnique({
      where: { id: classId },
      select: { id: true, name: true, schoolId: true },
    });

    if (!classEntity) {
      throw new NotFoundException(`Class with ID ${classId} not found`);
    }

    if (currentUser.role === Role.SCHOOL_ADMIN) {
      if (
        !currentUser.schoolId ||
        classEntity.schoolId !== currentUser.schoolId
      ) {
        throw new ForbiddenException(
          'Access denied. You can only view timetable for classes in your school',
        );
      }
    } else if (
      currentUser.schoolId &&
      classEntity.schoolId !== currentUser.schoolId
    ) {
      throw new ForbiddenException(
        'Access denied. You can only view timetable for classes in your school',
      );
    }

    const { page, limit, skip } = normalizePagination(viewTimetableDto, 50);
    const cacheKey = `timetable:class:${classId}:d${viewTimetableDto.day || 'all'}:p${page}:l${limit}`;

    return this.cache.getOrSet(
      cacheKey,
      async () => {
        const where: any = { classId };
        if (viewTimetableDto.day) {
          where.day = viewTimetableDto.day;
        }

        const [timetables, total] = await Promise.all([
          this.prisma.timetable.findMany({
            where,
            skip,
            take: limit,
            select: {
              id: true,
              day: true,
              startTime: true,
              endTime: true,
              room: true,
              classId: true,
              subjectId: true,
              teacherId: true,
              subject: {
                select: {
                  id: true,
                  name: true,
                  code: true,
                },
              },
              teacher: {
                select: {
                  id: true,
                  user: {
                    select: {
                      id: true,
                      firstName: true,
                      lastName: true,
                    },
                  },
                },
              },
            },
            orderBy: [{ day: 'asc' }, { startTime: 'asc' }],
          }),
          this.prisma.timetable.count({ where }),
        ]);

        const groupedByDay: Record<string, any[]> = {};
        const days = [
          DayOfWeek.MONDAY,
          DayOfWeek.TUESDAY,
          DayOfWeek.WEDNESDAY,
          DayOfWeek.THURSDAY,
          DayOfWeek.FRIDAY,
          DayOfWeek.SATURDAY,
          DayOfWeek.SUNDAY,
        ];

        days.forEach((day) => {
          groupedByDay[day] = timetables.filter((t) => t.day === day);
        });

        return {
          class: {
            id: classEntity.id,
            name: classEntity.name,
          },
          timetable: groupedByDay,
          entries: timetables,
          data: timetables,
          totalEntries: total,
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
   * Get weekly timetable for a specific teacher/staff (paginated max 50, cached 10 min)
   */
  async findByTeacher(
    teacherId: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
    paginationDto?: PaginationDto,
  ) {
    await this.getEffectiveSchoolId(currentUser);

    const teacher = await this.prisma.teacher.findFirst({
      where: {
        OR: [{ id: teacherId }, { userId: teacherId }],
      },
      select: {
        id: true,
        qualification: true,
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
          },
        },
      },
    });

    if (!teacher) {
      throw new NotFoundException(`Teacher with ID ${teacherId} not found`);
    }

    const { page, limit, skip } = normalizePagination(paginationDto, 50);
    const cacheKey = `timetable:teacher:${teacher.id}:p${page}:l${limit}`;

    return this.cache.getOrSet(
      cacheKey,
      async () => {
        const where = { teacherId: teacher.id };
        const [timetables, total] = await Promise.all([
          this.prisma.timetable.findMany({
            where,
            skip,
            take: limit,
            select: {
              id: true,
              day: true,
              startTime: true,
              endTime: true,
              room: true,
              classId: true,
              subjectId: true,
              teacherId: true,
              class: {
                select: {
                  id: true,
                  name: true,
                },
              },
              subject: {
                select: {
                  id: true,
                  name: true,
                  code: true,
                },
              },
              teacher: {
                select: {
                  id: true,
                  user: {
                    select: {
                      id: true,
                      firstName: true,
                      lastName: true,
                    },
                  },
                },
              },
            },
            orderBy: [{ day: 'asc' }, { startTime: 'asc' }],
          }),
          this.prisma.timetable.count({ where }),
        ]);

        const days = [
          DayOfWeek.MONDAY,
          DayOfWeek.TUESDAY,
          DayOfWeek.WEDNESDAY,
          DayOfWeek.THURSDAY,
          DayOfWeek.FRIDAY,
          DayOfWeek.SATURDAY,
        ];

        const groupedByDay: Record<string, any[]> = {};
        days.forEach((day) => {
          groupedByDay[day] = timetables.filter((t) => t.day === day);
        });

        return {
          teacher: {
            id: teacher.id,
            name: `${teacher.user.firstName} ${teacher.user.lastName}`,
            email: teacher.user.email,
            qualification: teacher.qualification,
          },
          timetable: groupedByDay,
          entries: timetables,
          data: timetables,
          totalEntries: total,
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
   * Get all timetables (paginated max 50 items per page)
   */
  async findAll(
    viewTimetableDto: ViewTimetableDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    const { page, limit, skip } = normalizePagination(viewTimetableDto, 20);
    const where: any = {};

    if (currentUser.role === Role.SCHOOL_ADMIN) {
      if (!currentUser.schoolId) {
        throw new ForbiddenException(
          'School admin must be associated with a school',
        );
      }

      where.class = {
        schoolId: currentUser.schoolId,
      };
    } else if (currentUser.schoolId) {
      where.class = {
        schoolId: currentUser.schoolId,
      };
    }

    if (viewTimetableDto.classId) {
      where.classId = viewTimetableDto.classId;
    }

    if (viewTimetableDto.teacherId) {
      where.teacherId = viewTimetableDto.teacherId;
    }

    if (viewTimetableDto.day) {
      where.day = viewTimetableDto.day;
    }

    const [data, total] = await Promise.all([
      this.prisma.timetable.findMany({
        where,
        skip,
        take: limit,
        select: {
          id: true,
          day: true,
          startTime: true,
          endTime: true,
          room: true,
          classId: true,
          subjectId: true,
          teacherId: true,
          class: {
            select: {
              id: true,
              name: true,
            },
          },
          subject: {
            select: {
              id: true,
              name: true,
              code: true,
            },
          },
          teacher: {
            select: {
              id: true,
              user: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                },
              },
            },
          },
        },
        orderBy: [{ classId: 'asc' }, { day: 'asc' }, { startTime: 'asc' }],
      }),
      this.prisma.timetable.count({ where }),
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
   * Get current teacher's timetable (paginated max 50, cached 10 min)
   */
  async getMyTimetable(
    currentUser: {
      userId: string;
      role: Role;
      schoolId?: string;
    },
    paginationDto?: PaginationDto,
  ) {
    if (currentUser.role !== Role.TEACHER) {
      throw new ForbiddenException(
        'Only teachers can access their own timetable',
      );
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException('Teacher must be associated with a school');
    }

    const teacher = await this.prisma.teacher.findFirst({
      where: {
        userId: currentUser.userId,
        schoolId: currentUser.schoolId,
      },
      select: { id: true },
    });

    if (!teacher) {
      return {
        teacher: {
          id: null,
          name:
            `${currentUser['firstName'] || ''} ${currentUser['lastName'] || ''}`.trim() ||
            'Teacher',
        },
        timetable: {},
        entries: [],
        data: [],
        totalEntries: 0,
        meta: { page: 1, limit: 50, total: 0, totalPages: 0 },
        message: 'Teacher profile not found. Please contact administration.',
      };
    }

    const { page, limit, skip } = normalizePagination(paginationDto, 50);
    const cacheKey = `timetable:my:${teacher.id}:p${page}:l${limit}`;

    return this.cache.getOrSet(
      cacheKey,
      async () => {
        const where = { teacherId: teacher.id };
        const [timetables, total] = await Promise.all([
          this.prisma.timetable.findMany({
            where,
            skip,
            take: limit,
            select: {
              id: true,
              day: true,
              startTime: true,
              endTime: true,
              room: true,
              classId: true,
              subjectId: true,
              teacherId: true,
              class: {
                select: {
                  id: true,
                  name: true,
                },
              },
              subject: {
                select: {
                  id: true,
                  name: true,
                  code: true,
                },
              },
            },
            orderBy: [{ day: 'asc' }, { startTime: 'asc' }],
          }),
          this.prisma.timetable.count({ where }),
        ]);

        const groupedByDay: Record<string, any[]> = {};
        const days = [
          DayOfWeek.MONDAY,
          DayOfWeek.TUESDAY,
          DayOfWeek.WEDNESDAY,
          DayOfWeek.THURSDAY,
          DayOfWeek.FRIDAY,
          DayOfWeek.SATURDAY,
          DayOfWeek.SUNDAY,
        ];

        days.forEach((day) => {
          groupedByDay[day] = timetables
            .filter((t) => t.day === day)
            .map((entry) => ({
              ...entry,
              className: entry.class?.name,
              subjectName: entry.subject?.name,
              room: entry.room || 'Room 102',
            }));
        });

        return {
          teacher: {
            id: teacher.id,
            name:
              `${currentUser['firstName'] || ''} ${currentUser['lastName'] || ''}`.trim() ||
              'Teacher',
          },
          timetable: groupedByDay,
          entries: timetables,
          data: timetables,
          totalEntries: total,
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
   * Get timetable by ID
   * Read-only for all authenticated users
   */
  async findOne(
    id: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    const timetable = await this.prisma.timetable.findUnique({
      where: { id },
      include: {
        class: {
          select: {
            id: true,
            name: true,
            schoolId: true,
          },
        },
        subject: {
          select: {
            id: true,
            name: true,
            code: true,
          },
        },
        teacher: {
          include: {
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        },
      },
    });

    if (!timetable) {
      throw new NotFoundException(`Timetable with ID ${id} not found`);
    }

    // RBAC: Verify access based on school
    if (currentUser.role === Role.SCHOOL_ADMIN) {
      if (
        !currentUser.schoolId ||
        timetable.class.schoolId !== currentUser.schoolId
      ) {
        throw new ForbiddenException(
          'Access denied. You can only view timetable for classes in your school',
        );
      }
    } else if (
      currentUser.schoolId &&
      timetable.class.schoolId !== currentUser.schoolId
    ) {
      throw new ForbiddenException(
        'Access denied. You can only view timetable for classes in your school',
      );
    }

    await this.cache.delByPrefix('timetable:');

    return timetable;
  }

  /**
   * Update timetable
   * Only SCHOOL_ADMIN can update
   */
  async update(
    id: string,
    updateTimetableDto: UpdateTimetableDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (
      currentUser.role !== Role.SCHOOL_ADMIN &&
      currentUser.role !== Role.SUPER_ADMIN &&
      currentUser.role !== Role.TEACHER
    ) {
      throw new ForbiddenException('Only staff or admins can update timetable');
    }

    const schoolId = await this.getEffectiveSchoolId(currentUser);

    const timetable = await this.prisma.timetable.findUnique({
      where: { id },
      include: {
        class: true,
      },
    });

    if (!timetable) {
      throw new NotFoundException(`Timetable with ID ${id} not found`);
    }

    // Verify timetable belongs to school admin's school
    if (timetable.class.schoolId !== schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only update timetable for classes in your school',
      );
    }

    // Validate time range if times are being updated
    if (updateTimetableDto.startTime || updateTimetableDto.endTime) {
      const startTime = updateTimetableDto.startTime || timetable.startTime;
      const endTime = updateTimetableDto.endTime || timetable.endTime;

      if (this.timeToMinutes(startTime) >= this.timeToMinutes(endTime)) {
        throw new BadRequestException('startTime must be before endTime');
      }
    }

    // If teacher or time is being updated, check for clashes
    if (
      updateTimetableDto.teacherId ||
      updateTimetableDto.startTime ||
      updateTimetableDto.endTime ||
      updateTimetableDto.day
    ) {
      const teacherId = updateTimetableDto.teacherId || timetable.teacherId;
      const day = updateTimetableDto.day || timetable.day;
      const startTime = updateTimetableDto.startTime || timetable.startTime;
      const endTime = updateTimetableDto.endTime || timetable.endTime;

      const clashCheck = await this.detectTeacherClash(
        teacherId,
        day,
        startTime,
        endTime,
        id, // Exclude current entry
      );

      if (clashCheck.hasClash) {
        throw new ConflictException(
          `Teacher clash detected! Teacher is already assigned to ${clashCheck.conflictingEntry.subject.name} in ${clashCheck.conflictingEntry.class.name} at ${clashCheck.conflictingEntry.startTime}-${clashCheck.conflictingEntry.endTime} on ${day}`,
        );
      }
    }

    // Validate subject and teacher if being updated
    if (updateTimetableDto.subjectId) {
      const subject = await this.prisma.subject.findUnique({
        where: { id: updateTimetableDto.subjectId },
      });

      if (!subject || subject.schoolId !== currentUser.schoolId) {
        throw new NotFoundException('Subject not found or invalid');
      }

      const teacherId = updateTimetableDto.teacherId || timetable.teacherId;
      if (subject.teacherId !== teacherId) {
        throw new BadRequestException(
          'Teacher is not assigned to this subject',
        );
      }
    }

    if (updateTimetableDto.teacherId) {
      const teacher = await this.prisma.teacher.findUnique({
        where: { id: updateTimetableDto.teacherId },
      });

      if (!teacher || teacher.schoolId !== currentUser.schoolId) {
        throw new NotFoundException('Teacher not found or invalid');
      }
    }

    const updatedTimetable = await this.prisma.timetable.update({
      where: { id },
      data: updateTimetableDto,
      include: {
        class: {
          select: {
            id: true,
            name: true,
          },
        },
        subject: {
          select: {
            id: true,
            name: true,
            code: true,
          },
        },
        teacher: {
          include: {
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        },
      },
    });

    await this.cache.delByPrefix('timetable:');

    return updatedTimetable;
  }

  /**
   * Delete timetable
   * Only SCHOOL_ADMIN can delete
   */
  async remove(
    id: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (
      currentUser.role !== Role.SCHOOL_ADMIN &&
      currentUser.role !== Role.SUPER_ADMIN &&
      currentUser.role !== Role.TEACHER
    ) {
      throw new ForbiddenException('Only staff or admins can delete timetable');
    }

    const schoolId = await this.getEffectiveSchoolId(currentUser);

    const timetable = await this.prisma.timetable.findUnique({
      where: { id },
      include: {
        class: true,
      },
    });

    if (!timetable) {
      throw new NotFoundException(`Timetable with ID ${id} not found`);
    }

    // Verify timetable belongs to school admin's school
    if (timetable.class.schoolId !== schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only delete timetable for classes in your school',
      );
    }

    await this.prisma.timetable.delete({
      where: { id },
    });

    await this.cache.delByPrefix('timetable:');

    return {
      message: 'Timetable entry deleted successfully',
    };
  }
}
