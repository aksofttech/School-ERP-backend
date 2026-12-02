import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ensureUniqueUserPhone } from '../common/utils/business-validation';
import {
  decryptSensitiveValue,
  encryptSensitiveValue,
  maskSensitiveValue,
} from '../common/utils/encryption.util';
import {
  assertStrongPassword,
  recordPasswordHistory,
} from '../common/utils/password-policy';
import { CreateParentDto } from './dto/create-parent.dto';
import { UpdateParentDto } from './dto/update-parent.dto';
import { MapStudentsDto } from './dto/map-students.dto';
import { ListParentsDto } from './dto/list-parents.dto';
import { PaginatedResult, PaginationDto, normalizePagination } from '../common/utils/pagination.dto';
import * as bcrypt from 'bcrypt';
import { Role } from '@prisma/client';

@Injectable()
export class ParentsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Create parent profile
   * Only SCHOOL_ADMIN can create parents
   */
  async create(
    createParentDto: CreateParentDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (currentUser.role !== Role.SCHOOL_ADMIN) {
      throw new ForbiddenException('Only SCHOOL_ADMIN can create parents');
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException(
        'School admin must be associated with a school',
      );
    }

    const {
      email,
      password,
      firstName,
      lastName,
      phone,
      studentIds,
      aadharNumber,
      bankAccountNumber,
      bankIfsc,
      bankAccountHolder,
    } = createParentDto;

    assertStrongPassword(password);

    // Check if user with email already exists
    const existingUser = await this.prisma.user.findUnique({
      where: { email },
    });

    if (existingUser) {
      throw new ConflictException('User with this email already exists');
    }

    await ensureUniqueUserPhone(this.prisma, phone, undefined, 'Parent');

    // Validate students if provided
    if (studentIds && studentIds.length > 0) {
      const students = await this.prisma.student.findMany({
        where: {
          id: { in: studentIds },
        },
      });

      if (students.length !== studentIds.length) {
        throw new NotFoundException('One or more students not found');
      }

      // Verify all students belong to the school
      const invalidStudents = students.filter(
        (s) => s.schoolId !== currentUser.schoolId,
      );

      if (invalidStudents.length > 0) {
        throw new ForbiddenException(
          'All students must belong to the same school',
        );
      }
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Use transaction to create user and parent atomically
    const createdParent = await this.prisma.$transaction(async (tx) => {
      // Create user
      const user = await tx.user.create({
        data: {
          email,
          password: hashedPassword,
          firstName,
          lastName,
          phone,
          role: Role.PARENT,
          schoolId: currentUser.schoolId,
        },
      });

      // Create parent profile
      const parent = await tx.parent.create({
        data: {
          userId: user.id,
          schoolId: currentUser.schoolId,
          ...(studentIds &&
            studentIds.length > 0 && {
              students: {
                connect: studentIds.map((id) => ({ id })),
              },
            }),
        },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              firstName: true,
              lastName: true,
              phone: true,
              isActive: true,
            },
          },
          students: {
            include: {
              user: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true,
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

      return { parent, userId: user.id };
    });

    await recordPasswordHistory(this.prisma, createdParent.userId, hashedPassword);

    if (aadharNumber || bankAccountNumber || bankIfsc || bankAccountHolder) {
      await this.saveEncryptedSensitiveDetails(createdParent.parent.id, {
        aadharNumber,
        bankAccountNumber,
        bankIfsc,
        bankAccountHolder,
      });
    }

    return createdParent.parent;
  }

  private sensitiveKey(parentId: string): string {
    return `INTERNAL_PARENT_KYC:${parentId}`;
  }

  /**
   * Stores parent Aadhar and bank account details encrypted at rest using AES-256-GCM.
   */
  async saveEncryptedSensitiveDetails(
    parentId: string,
    payload: {
      aadharNumber?: string;
      bankAccountNumber?: string;
      bankIfsc?: string;
      bankAccountHolder?: string;
    },
  ) {
    const encryptedBlob = {
      aadharNumber: payload.aadharNumber
        ? encryptSensitiveValue(payload.aadharNumber)
        : undefined,
      bankAccountNumber: payload.bankAccountNumber
        ? encryptSensitiveValue(payload.bankAccountNumber)
        : undefined,
      bankIfsc: payload.bankIfsc
        ? encryptSensitiveValue(payload.bankIfsc.toUpperCase())
        : undefined,
      bankAccountHolder: payload.bankAccountHolder
        ? encryptSensitiveValue(payload.bankAccountHolder)
        : undefined,
      updatedAt: new Date().toISOString(),
    };

    const existing = await this.prisma.systemLog.findFirst({
      where: { level: this.sensitiveKey(parentId) },
      orderBy: { createdAt: 'desc' },
    });

    const serialized = JSON.stringify(encryptedBlob);
    if (existing) {
      await this.prisma.systemLog.update({
        where: { id: existing.id },
        data: { message: serialized },
      });
    } else {
      await this.prisma.systemLog.create({
        data: {
          level: this.sensitiveKey(parentId),
          message: serialized,
        },
      });
    }
  }

  async getSensitiveDetails(
    parentId: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
    includeDecrypted = false,
  ) {
    const parent = await this.prisma.parent.findUnique({
      where: { id: parentId },
      select: { id: true, userId: true, schoolId: true },
    });

    if (!parent) {
      throw new NotFoundException(`Parent with ID ${parentId} not found`);
    }

    if (currentUser.role === Role.SCHOOL_ADMIN) {
      if (!currentUser.schoolId || parent.schoolId !== currentUser.schoolId) {
        throw new ForbiddenException('Access denied.');
      }
    } else if (currentUser.role === Role.PARENT) {
      if (parent.userId !== currentUser.userId) {
        throw new ForbiddenException('Access denied.');
      }
    } else {
      throw new ForbiddenException('Insufficient permissions.');
    }

    const row = await this.prisma.systemLog.findFirst({
      where: { level: this.sensitiveKey(parentId) },
      orderBy: { createdAt: 'desc' },
      select: { message: true, createdAt: true },
    });

    if (!row) {
      return {
        parentId,
        aadharMasked: null,
        bankAccountMasked: null,
        bankIfscMasked: null,
        bankAccountHolder: null,
        encryptedAtRest: true,
      };
    }

    const parsed = JSON.parse(row.message);
    const aadhar = decryptSensitiveValue(parsed.aadharNumber);
    const bankAccount = decryptSensitiveValue(parsed.bankAccountNumber);
    const ifsc = decryptSensitiveValue(parsed.bankIfsc);
    const holder = decryptSensitiveValue(parsed.bankAccountHolder);

    return {
      parentId,
      aadharMasked: maskSensitiveValue(aadhar, 4),
      bankAccountMasked: maskSensitiveValue(bankAccount, 4),
      bankIfscMasked: maskSensitiveValue(ifsc, 4),
      bankAccountHolder: holder,
      ...(includeDecrypted
        ? {
            aadharNumber: aadhar,
            bankAccountNumber: bankAccount,
            bankIfsc: ifsc,
          }
        : {}),
      encryptedAtRest: true,
      updatedAt: parsed.updatedAt || row.createdAt,
    };
  }

  /**
   * List parents with students
   * Only SCHOOL_ADMIN can list parents
   */
  async findAll(
    listParentsDto: ListParentsDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ): Promise<PaginatedResult<any>> {
    if (currentUser.role !== Role.SCHOOL_ADMIN) {
      throw new ForbiddenException('Only SCHOOL_ADMIN can list parents');
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException(
        'School admin must be associated with a school',
      );
    }

    const { page, limit, skip } = normalizePagination(listParentsDto, 10);

    const where = {
      schoolId: currentUser.schoolId,
    };

    const [data, total] = await Promise.all([
      this.prisma.parent.findMany({
        where,
        skip,
        take: limit,
        include: {
          user: {
            select: {
              id: true,
              email: true,
              firstName: true,
              lastName: true,
              phone: true,
              isActive: true,
            },
          },
          students: {
            include: {
              user: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true,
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
          _count: {
            select: {
              students: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.parent.count({ where }),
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
   * Get parent by ID
   * - SCHOOL_ADMIN can view any parent from their school
   * - PARENT can only view their own profile with linked students
   */
  async findOne(
    id: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    const parent = await this.prisma.parent.findUnique({
      where: { id },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            phone: true,
            isActive: true,
          },
        },
        students: {
          include: {
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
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
        school: {
          select: {
            id: true,
            name: true,
            code: true,
          },
        },
        _count: {
          select: {
            students: true,
          },
        },
      },
    });

    if (!parent) {
      throw new NotFoundException(`Parent with ID ${id} not found`);
    }

    // RBAC checks
    if (currentUser.role === Role.SCHOOL_ADMIN) {
      if (!currentUser.schoolId || parent.schoolId !== currentUser.schoolId) {
        throw new ForbiddenException(
          'Access denied. You can only access parents from your school',
        );
      }
    } else if (currentUser.role === Role.PARENT) {
      // PARENT can only view their own profile
      if (parent.userId !== currentUser.userId) {
        throw new ForbiddenException(
          'Access denied. You can only view your own profile',
        );
      }
    } else {
      throw new ForbiddenException(
        'Only SCHOOL_ADMIN and PARENT can view parent profiles',
      );
    }

    const kycMasked = await this.getSensitiveDetails(parent.id, currentUser, false).catch(
      () => null,
    );

    return {
      ...parent,
      kycMasked,
    };
  }

  /**
   * Get linked students for parent
   * PARENT can view their linked students
   */
  async getLinkedStudents(
    currentUser: {
      userId: string;
      role: Role;
      schoolId?: string;
    },
    paginationDto?: PaginationDto,
  ) {
    if (currentUser.role !== Role.PARENT) {
      throw new ForbiddenException('Only PARENT can view linked students');
    }

    const parent = await this.prisma.parent.findFirst({
      where: {
        userId: currentUser.userId,
      },
      select: {
        id: true,
        userId: true,
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    });

    if (!parent) {
      throw new NotFoundException('Parent profile not found');
    }

    const { page, limit, skip } = normalizePagination(paginationDto, 50);
    const where = {
      parents: { some: { id: parent.id } },
    };

    const [students, total] = await Promise.all([
      this.prisma.student.findMany({
        where,
        skip,
        take: limit,
        select: {
          id: true,
          rollNumber: true,
          gender: true,
          dob: true,
          classId: true,
          sectionId: true,
          user: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true,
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
        orderBy: { rollNumber: 'asc' },
      }),
      this.prisma.student.count({ where }),
    ]);

    return {
      parent: {
        id: parent.id,
        user: {
          id: parent.userId,
          firstName: parent.user.firstName,
          lastName: parent.user.lastName,
        },
      },
      students,
      data: students,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Map students to parent
   * Only SCHOOL_ADMIN can map students
   */
  async mapStudents(
    id: string,
    mapStudentsDto: MapStudentsDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (currentUser.role !== Role.SCHOOL_ADMIN) {
      throw new ForbiddenException(
        'Only SCHOOL_ADMIN can map students to parents',
      );
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException(
        'School admin must be associated with a school',
      );
    }

    const parent = await this.prisma.parent.findUnique({
      where: { id },
    });

    if (!parent) {
      throw new NotFoundException(`Parent with ID ${id} not found`);
    }

    // Verify the parent belongs to the school admin's school
    if (parent.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only map students to parents from your school',
      );
    }

    const { studentIds } = mapStudentsDto;

    // Validate students
    const students = await this.prisma.student.findMany({
      where: {
        id: { in: studentIds },
      },
    });

    if (students.length !== studentIds.length) {
      throw new NotFoundException('One or more students not found');
    }

    // Verify all students belong to the school
    const invalidStudents = students.filter(
      (s) => s.schoolId !== currentUser.schoolId,
    );

    if (invalidStudents.length > 0) {
      throw new ForbiddenException(
        'All students must belong to the same school',
      );
    }

    // Map students to parent (replace existing mappings)
    const updatedParent = await this.prisma.parent.update({
      where: { id },
      data: {
        students: {
          set: studentIds.map((studentId) => ({ id: studentId })),
        },
      },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            phone: true,
            isActive: true,
          },
        },
        students: {
          include: {
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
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

    return updatedParent;
  }

  /**
   * Update parent
   * Only SCHOOL_ADMIN can update parents
   */
  async update(
    id: string,
    updateParentDto: UpdateParentDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (currentUser.role !== Role.SCHOOL_ADMIN) {
      throw new ForbiddenException('Only SCHOOL_ADMIN can update parents');
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException(
        'School admin must be associated with a school',
      );
    }

    const parent = await this.prisma.parent.findUnique({
      where: { id },
    });

    if (!parent) {
      throw new NotFoundException(`Parent with ID ${id} not found`);
    }

    // Verify the parent belongs to the school admin's school
    if (parent.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only update parents from your school',
      );
    }

    if (updateParentDto.phone) {
      await ensureUniqueUserPhone(
        this.prisma,
        updateParentDto.phone,
        parent.userId,
        'Parent',
      );
    }

    // Update user info if provided
    if (
      updateParentDto.firstName ||
      updateParentDto.lastName ||
      updateParentDto.phone
    ) {
      await this.prisma.user.update({
        where: { id: parent.userId },
        data: {
          ...(updateParentDto.firstName && {
            firstName: updateParentDto.firstName,
          }),
          ...(updateParentDto.lastName && {
            lastName: updateParentDto.lastName,
          }),
          ...(updateParentDto.phone !== undefined && {
            phone: updateParentDto.phone,
          }),
        },
      });
    }

    const updatedParent = await this.prisma.parent.findUnique({
      where: { id },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            phone: true,
            isActive: true,
          },
        },
        students: {
          include: {
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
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

    return updatedParent;
  }

  /**
   * Delete parent
   * Only SCHOOL_ADMIN can delete parents
   */
  async remove(
    id: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (currentUser.role !== Role.SCHOOL_ADMIN) {
      throw new ForbiddenException('Only SCHOOL_ADMIN can delete parents');
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException(
        'School admin must be associated with a school',
      );
    }

    const parent = await this.prisma.parent.findUnique({
      where: { id },
    });

    if (!parent) {
      throw new NotFoundException(`Parent with ID ${id} not found`);
    }

    // Verify the parent belongs to the school admin's school
    if (parent.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only delete parents from your school',
      );
    }

    // Use transaction to delete parent and user
    return await this.prisma.$transaction(async (tx) => {
      // Delete parent (this will disconnect from students automatically)
      await tx.parent.delete({
        where: { id },
      });

      // Delete user
      await tx.user.delete({
        where: { id: parent.userId },
      });

      return {
        message: `Parent has been deleted successfully`,
      };
    });
  }
}
