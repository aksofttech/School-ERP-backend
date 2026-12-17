export type ExportFormat = 'xlsx' | 'pdf';

export type ExportType =
  | 'student-attendance'
  | 'teacher-attendance'
  | 'fee-receipt'
  | 'fee-defaulters'
  | 'fee-collection'
  | 'payroll'
  | 'report-card'
  | 'class-report-cards'
  | 'admit-card'
  | 'timetable'
  | 'students'
  | 'teachers'
  | 'staff'
  | 'transport'
  | 'library';

export type ExportColumnType = 'text' | 'number' | 'currency' | 'date';

export interface ExportColumn {
  header: string;
  key: string;
  width?: number;
  type?: ExportColumnType;
  numFmt?: string;
}

export interface ExportDataset {
  title: string;
  subtitle?: string;
  sheetName?: string;
  fileNameBase: string;
  columns: ExportColumn[];
  rows: Array<Record<string, any>>;
  /**
   * Force async BullMQ processing regardless of row count (e.g., Puppeteer HTML batch PDFs).
   */
  forceAsync?: boolean;
  /**
   * Optional HTML document body for Puppeteer-backed async report cards / receipts.
   */
  htmlContent?: string;
  /**
   * Optional custom PDFKit drawer when rendering single receipts, admit cards, or Puppeteer fallback.
   */
  customPdfDraw?: (doc: any) => void | Promise<void>;
}

export interface QueuedExportJobPayload {
  type: ExportType;
  format: ExportFormat;
  query: Record<string, any>;
  schoolId: string;
  requestedByUserId: string;
  requestedByRole: string;
}

export const SYNC_ROW_THRESHOLD = 500;
export const MAX_EXPORT_RANGE_DAYS = 185;
