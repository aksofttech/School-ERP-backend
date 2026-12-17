import {
  IsNotEmpty,
  IsUUID,
  IsDateString,
  IsArray,
  ValidateNested,
  IsEnum,
  IsOptional,
  IsString,
} from 'class-validator';
import { Type } from 'class-transformer';
import { AttendanceStatus } from '@prisma/client';

export class StudentAttendanceDto {
  @IsUUID()
  @IsNotEmpty()
  studentId: string;

  @IsEnum(AttendanceStatus)
  @IsNotEmpty()
  status: AttendanceStatus;
}

export class MarkAttendanceDto {
  @IsUUID()
  @IsNotEmpty()
  classId: string;

  @IsDateString()
  @IsNotEmpty()
  date: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => StudentAttendanceDto)
  @IsNotEmpty()
  students: StudentAttendanceDto[];
}

export enum TeacherAttendanceStatus {
  PRESENT = 'PRESENT',
  ABSENT = 'ABSENT',
  LATE = 'LATE',
  EXCUSED = 'EXCUSED',
}

export class TeacherAttendanceRecordDto {
  @IsUUID()
  @IsNotEmpty()
  teacherId: string;

  @IsEnum(TeacherAttendanceStatus)
  @IsNotEmpty()
  status: TeacherAttendanceStatus;

  @IsOptional()
  @IsDateString()
  date?: string;
}

export class MarkTeacherAttendanceDto {
  @IsDateString()
  @IsNotEmpty()
  date: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TeacherAttendanceRecordDto)
  @IsNotEmpty()
  records: TeacherAttendanceRecordDto[];
}

export class TeacherAttendanceQueryDto {
  @IsOptional()
  @IsDateString()
  date?: string;

  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsDateString()
  endDate?: string;

  @IsOptional()
  @IsString()
  month?: string;

  @IsOptional()
  @IsUUID()
  teacherId?: string;
}
