export type ExamFormStatus =
  | 'PENDING_PAYMENT'
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'REJECTED';

export type ExamPaymentStatus = 'PENDING' | 'PAID';

export interface ExamRoomConfig {
  id: string;
  schoolId: string;
  name: string;
  capacity: number;
  building?: string;
}

export interface StudentCardMetadata {
  studentId: string;
  schoolId: string;
  bloodGroup?: string;
  emergencyPhone?: string;
  parentName?: string;
  photoUrl?: string;
  photoKey?: string;
  updatedAt: string;
}

export interface ExamSubjectScheduleItem {
  subject: string;
  date: string;
  timeSlot: string;
  roomNumber?: string;
  maxMarks?: number;
}

export interface ExamFormRecord {
  id: string;
  schoolId: string;
  studentId: string;
  examId: string;
  submittedByUserId: string;
  subjects: string[];
  photoUrl?: string;
  photoKey?: string;
  bloodGroup?: string;
  emergencyPhone?: string;
  examFeeAmount: number;
  feeId?: string;
  paymentStatus: ExamPaymentStatus;
  paymentMethod?: string;
  transactionRef?: string;
  paidAt?: string;
  status: ExamFormStatus;
  roomNumber?: string;
  seatNumber?: string;
  timeSlot: string;
  admitToken?: string;
  admitCardFileName?: string;
  admitCardKey?: string;
  admitCardUrl?: string;
  reviewedByUserId?: string;
  reviewedAt?: string;
  remarks?: string;
  createdAt: string;
  updatedAt: string;
}

export interface QueuedBulkExamDocsPayload {
  type: 'bulk-admit-cards' | 'bulk-id-cards';
  classId: string;
  sectionId?: string;
  examId?: string;
  roomNumber?: string;
  autoAssignRooms?: boolean;
  timeSlot?: string;
  schoolId: string;
  requestedByUserId: string;
}
