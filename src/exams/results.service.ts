import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ViewResultsDto } from './dto/view-results.dto';
import { PaginatedResult, PaginationDto, normalizePagination } from '../common/utils/pagination.dto';
import { Role } from '@prisma/client';

@Injectable()
export class ResultsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Calculate grade based on percentage
   */
  private calculateGrade(percentage: number): string {
    if (percentage >= 90) return 'A+';
    if (percentage >= 80) return 'A';
    if (percentage >= 70) return 'B+';
    if (percentage >= 60) return 'B';
    if (percentage >= 50) return 'C+';
    if (percentage >= 40) return 'C';
    if (percentage >= 33) return 'D';
    return 'F';
  }

  /**
   * Auto-generate results for an exam
   * Calculates grades automatically
   */
  async generateResults(
    examId: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ) {
    if (
      currentUser.role !== Role.TEACHER &&
      currentUser.role !== Role.SCHOOL_ADMIN
    ) {
      throw new ForbiddenException(
        'Only TEACHER or SCHOOL_ADMIN can generate results',
      );
    }

    if (!currentUser.schoolId) {
      throw new ForbiddenException('Teacher must be associated with a school');
    }

    // Verify exam exists and belongs to school
    const exam = await this.prisma.exam.findUnique({
      where: { id: examId },
      include: {
        class: true,
        results: true,
      },
    });

    if (!exam) {
      throw new NotFoundException(`Exam with ID ${examId} not found`);
    }

    if (exam.class.schoolId !== currentUser.schoolId) {
      throw new ForbiddenException(
        'Access denied. You can only generate results for exams in your school',
      );
    }

    if (exam.results.length === 0) {
      throw new BadRequestException(
        'No marks entered for this exam. Please enter marks first.',
      );
    }

    // Get all students in the class
    const students = await this.prisma.student.findMany({
      where: {
        classId: exam.classId,
      },
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    });

    // Calculate results with grades
    const results = exam.results.map((result) => {
      const percentage = (result.marks / (exam as any).totalMarks) * 100;
      const grade = this.calculateGrade(percentage);

      return {
        ...result,
        percentage: percentage.toFixed(2),
        grade,
        student: students.find((s) => s.id === result.studentId),
      };
    });

    // Calculate class statistics
    const totalMarks = results.reduce((sum, r) => sum + r.marks, 0);
    const averageMarks = totalMarks / results.length;
    const highestMarks = Math.max(...results.map((r) => r.marks));
    const lowestMarks = Math.min(...results.map((r) => r.marks));

    const gradeDistribution = results.reduce(
      (acc, r) => {
        acc[r.grade] = (acc[r.grade] || 0) + 1;
        return acc;
      },
      {} as Record<string, number>,
    );

    return {
      exam: {
        id: exam.id,
        name: exam.name,
        type: exam.type,
        date: exam.date,
      },
      class: {
        id: exam.class.id,
        name: exam.class.name,
      },
      results,
      statistics: {
        totalStudents: students.length,
        studentsWithMarks: results.length,
        averageMarks: averageMarks.toFixed(2),
        highestMarks: highestMarks.toFixed(2),
        lowestMarks: lowestMarks.toFixed(2),
        gradeDistribution,
      },
    };
  }

  /**
   * Get student results
   * - STUDENT can view their own results
   * - PARENT can view results for their linked students
   * - TEACHER can view any results in their school
   */
  async getStudentResults(
    studentId: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
    paginationDto?: PaginationDto,
  ) {
    // Verify student exists
    const student = await this.prisma.student.findUnique({
      where: { id: studentId },
      select: {
        id: true,
        rollNumber: true,
        schoolId: true,
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
          },
        },
        class: {
          select: { id: true, name: true },
        },
      },
    });

    if (!student) {
      throw new NotFoundException(`Student with ID ${studentId} not found`);
    }

    // RBAC checks
    if (currentUser.role === Role.STUDENT) {
      const currentStudent = await this.prisma.student.findFirst({
        where: {
          userId: currentUser.userId,
        },
        select: { id: true },
      });

      if (!currentStudent || currentStudent.id !== studentId) {
        throw new ForbiddenException(
          'Access denied. You can only view your own results',
        );
      }
    } else if (currentUser.role === Role.PARENT) {
      const parent = await this.prisma.parent.findFirst({
        where: {
          userId: currentUser.userId,
        },
        select: {
          students: { select: { id: true } },
        },
      });

      if (!parent) {
        throw new NotFoundException('Parent profile not found');
      }

      const linkedStudentIds = parent.students.map((s) => s.id);
      if (!linkedStudentIds.includes(studentId)) {
        throw new ForbiddenException(
          'Access denied. You can only view results for your linked students',
        );
      }
    } else if (currentUser.role === Role.TEACHER) {
      if (!currentUser.schoolId || student.schoolId !== currentUser.schoolId) {
        throw new ForbiddenException(
          'Access denied. You can only view results for students in your school',
        );
      }
    } else if (currentUser.role === Role.SCHOOL_ADMIN) {
      if (!currentUser.schoolId || student.schoolId !== currentUser.schoolId) {
        throw new ForbiddenException(
          'Access denied. You can only view results for students in your school',
        );
      }
    } else {
      throw new ForbiddenException('Access denied');
    }

    const { page, limit, skip } = normalizePagination(paginationDto, 50);
    const where = { studentId };

    // Get paginated exam results with totalMarks directly selected (eliminates N+1 query)
    const [results, total, aggregateStats] = await Promise.all([
      this.prisma.examResult.findMany({
        where,
        skip,
        take: limit,
        select: {
          id: true,
          marks: true,
          examId: true,
          studentId: true,
          exam: {
            select: {
              id: true,
              name: true,
              type: true,
              date: true,
              totalMarks: true,
              passingMarks: true,
              class: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          },
        },
        orderBy: {
          exam: {
            date: 'desc',
          },
        },
      }),
      this.prisma.examResult.count({ where }),
      this.prisma.examResult.aggregate({
        where,
        _avg: { marks: true },
      }),
    ]);

    const resultsWithGrades = results.map((result) => {
      const totalMarks = result.exam?.totalMarks || 100;
      const percentage = (result.marks / totalMarks) * 100;
      const grade = this.calculateGrade(percentage);

      return {
        ...result,
        percentage: percentage.toFixed(2),
        grade,
      };
    });

    const meta = {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    };

    if (total > 0) {
      const averageMarks = aggregateStats._avg.marks || 0;
      const overallGrade = this.calculateGrade(averageMarks);

      return {
        student: {
          id: student.id,
          name: `${student.user.firstName} ${student.user.lastName}`,
          rollNumber: student.rollNumber,
          class: student.class.name,
        },
        results: resultsWithGrades,
        statistics: {
          totalExams: total,
          averageMarks: averageMarks.toFixed(2),
          overallGrade,
        },
        meta,
      };
    }

    return {
      student: {
        id: student.id,
        name: `${student.user.firstName} ${student.user.lastName}`,
        rollNumber: student.rollNumber,
        class: student.class.name,
      },
      results: [],
      statistics: {
        totalExams: 0,
        averageMarks: '0.00',
        overallGrade: 'N/A',
      },
      meta,
    };
  }

  /**
   * Get exam results (paginated max 50 items per page, no SELECT *)
   */
  async getExamResults(
    examId: string,
    currentUser: { userId: string; role: Role; schoolId?: string },
    paginationDto?: PaginationDto,
  ) {
    // Verify exam exists without eagerly pulling all ExamResult rows
    const exam = await this.prisma.exam.findUnique({
      where: { id: examId },
      select: {
        id: true,
        name: true,
        type: true,
        date: true,
        totalMarks: true,
        passingMarks: true,
        classId: true,
        class: {
          select: {
            id: true,
            name: true,
            schoolId: true,
          },
        },
      },
    });

    if (!exam) {
      throw new NotFoundException(`Exam with ID ${examId} not found`);
    }

    // RBAC checks
    if (currentUser.role === Role.TEACHER) {
      if (
        !currentUser.schoolId ||
        exam.class.schoolId !== currentUser.schoolId
      ) {
        throw new ForbiddenException(
          'Access denied. You can only view results for exams in your school',
        );
      }
    } else if (currentUser.role === Role.SCHOOL_ADMIN) {
      if (
        !currentUser.schoolId ||
        exam.class.schoolId !== currentUser.schoolId
      ) {
        throw new ForbiddenException(
          'Access denied. You can only view results for exams in your school',
        );
      }
    } else if (currentUser.role === Role.STUDENT) {
      const student = await this.prisma.student.findFirst({
        where: {
          userId: currentUser.userId,
        },
        select: { classId: true },
      });

      if (!student || student.classId !== exam.classId) {
        throw new ForbiddenException(
          'Access denied. You can only view results for exams in your class',
        );
      }
    } else if (currentUser.role === Role.PARENT) {
      const parent = await this.prisma.parent.findFirst({
        where: {
          userId: currentUser.userId,
        },
        select: {
          students: { select: { classId: true } },
        },
      });

      if (!parent) {
        throw new NotFoundException('Parent profile not found');
      }

      const studentClassIds = parent.students.map((s) => s.classId);
      if (!studentClassIds.includes(exam.classId)) {
        throw new ForbiddenException(
          "Access denied. You can only view results for exams in your linked students' classes",
        );
      }
    } else {
      throw new ForbiddenException(
        'Only TEACHER, STUDENT, and PARENT can view results',
      );
    }

    const { page, limit, skip } = normalizePagination(paginationDto, 50);
    const where = { examId };

    const [resultsPage, totalCount, aggregates] = await Promise.all([
      this.prisma.examResult.findMany({
        where,
        skip,
        take: limit,
        select: {
          id: true,
          marks: true,
          examId: true,
          studentId: true,
          student: {
            select: {
              id: true,
              rollNumber: true,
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
        orderBy: { marks: 'desc' },
      }),
      this.prisma.examResult.count({ where }),
      this.prisma.examResult.aggregate({
        where,
        _avg: { marks: true },
        _max: { marks: true },
        _min: { marks: true },
      }),
    ]);

    const totalMarksForExam = exam.totalMarks || 100;
    const resultsWithGrades = resultsPage.map((result) => {
      const percentage = (result.marks / totalMarksForExam) * 100;
      const grade = this.calculateGrade(percentage);

      return {
        ...result,
        percentage: percentage.toFixed(2),
        grade,
      };
    });

    const meta = {
      page,
      limit,
      total: totalCount,
      totalPages: Math.ceil(totalCount / limit),
    };

    if (totalCount > 0) {
      const averageMarks = aggregates._avg.marks || 0;
      const highestMarks = aggregates._max.marks || 0;
      const lowestMarks = aggregates._min.marks || 0;

      const gradeDistribution = resultsWithGrades.reduce(
        (acc, r) => {
          acc[r.grade] = (acc[r.grade] || 0) + 1;
          return acc;
        },
        {} as Record<string, number>,
      );

      return {
        exam: {
          id: exam.id,
          name: exam.name,
          type: exam.type,
          date: exam.date,
        },
        class: {
          id: exam.class.id,
          name: exam.class.name,
        },
        results: resultsWithGrades,
        statistics: {
          totalStudents: totalCount,
          averageMarks: averageMarks.toFixed(2),
          highestMarks: highestMarks.toFixed(2),
          lowestMarks: lowestMarks.toFixed(2),
          gradeDistribution,
        },
        meta,
      };
    }

    return {
      exam: {
        id: exam.id,
        name: exam.name,
        type: exam.type,
        date: exam.date,
      },
      class: {
        id: exam.class.id,
        name: exam.class.name,
      },
      results: [],
      statistics: {
        totalStudents: 0,
        averageMarks: '0.00',
        highestMarks: '0.00',
        lowestMarks: '0.00',
        gradeDistribution: {},
      },
      meta,
    };
  }

  /**
   * Get class results
   * - TEACHER can view results for classes in their school
   * - STUDENT/PARENT can view results (read-only)
   */
  async getClassResults(
    classId: string,
    viewResultsDto: ViewResultsDto,
    currentUser: { userId: string; role: Role; schoolId?: string },
  ): Promise<PaginatedResult<any>> {
    const { examId } = viewResultsDto;
    const { page, limit, skip } = normalizePagination(viewResultsDto, 10);

    // Verify class exists
    const classEntity = await this.prisma.class.findUnique({
      where: { id: classId },
      select: { id: true, schoolId: true },
    });

    if (!classEntity) {
      throw new NotFoundException(`Class with ID ${classId} not found`);
    }

    // RBAC checks
    if (currentUser.role === Role.TEACHER) {
      if (
        !currentUser.schoolId ||
        classEntity.schoolId !== currentUser.schoolId
      ) {
        throw new ForbiddenException(
          'Access denied. You can only view results for classes in your school',
        );
      }
    } else if (currentUser.role === Role.SCHOOL_ADMIN) {
      if (
        !currentUser.schoolId ||
        classEntity.schoolId !== currentUser.schoolId
      ) {
        throw new ForbiddenException(
          'Access denied. You can only view results for classes in your school',
        );
      }
    } else if (currentUser.role === Role.STUDENT) {
      const student = await this.prisma.student.findFirst({
        where: {
          userId: currentUser.userId,
        },
      });

      if (!student || student.classId !== classId) {
        throw new ForbiddenException(
          'Access denied. You can only view results for your class',
        );
      }
    } else if (currentUser.role === Role.PARENT) {
      const parent = await this.prisma.parent.findFirst({
        where: {
          userId: currentUser.userId,
        },
        include: {
          students: true,
        },
      });

      if (!parent) {
        throw new NotFoundException('Parent profile not found');
      }

      const studentClassIds = parent.students.map((s) => s.classId);
      if (!studentClassIds.includes(classId)) {
        throw new ForbiddenException(
          "Access denied. You can only view results for your linked students' classes",
        );
      }
    } else {
      throw new ForbiddenException(
        'Only TEACHER, STUDENT, and PARENT can view results',
      );
    }

    const where: any = {
      exam: {
        classId,
      },
    };

    if (examId) {
      where.examId = examId;
    }

    const [data, total] = await Promise.all([
      this.prisma.examResult.findMany({
        where,
        skip,
        take: limit,
        select: {
          id: true,
          marks: true,
          examId: true,
          studentId: true,
          exam: {
            select: {
              id: true,
              name: true,
              type: true,
              date: true,
              totalMarks: true,
            },
          },
          student: {
            select: {
              id: true,
              rollNumber: true,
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
        orderBy: {
          exam: {
            date: 'desc',
          },
        },
      }),
      this.prisma.examResult.count({ where }),
    ]);

    // Calculate grades
    const resultsWithGrades = data.map((result) => {
      const percentage = (result.marks / (result.exam as any).totalMarks) * 100;
      const grade = this.calculateGrade(percentage);

      return {
        ...result,
        percentage: percentage.toFixed(2),
        grade,
      };
    });

    return {
      data: resultsWithGrades,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }
}
