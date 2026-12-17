import { BadRequestException, Logger } from '@nestjs/common';
import * as fs from 'fs';
import { Writable } from 'stream';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ExcelJS = require('exceljs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PDFDocument = require('pdfkit');
import {
  ExportColumn,
  ExportDataset,
  MAX_EXPORT_RANGE_DAYS,
} from './export.types';
import { JobProgressSnapshot } from '../queue/queue.types';

const logger = new Logger('ExportRenderer');

const BROWSER_CANDIDATE_PATHS = [
  process.env.PUPPETEER_EXECUTABLE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].filter((p): p is string => Boolean(p));

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function resolveDateInput(value?: string | Date): Date | undefined {
  if (!value) return undefined;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value;
  }
  const isoMatch = String(value).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    return new Date(
      Date.UTC(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3])),
    );
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

/**
 * Pitfall 3 protection: disallow unbounded date windows (max 6 months / 185 days)
 * to keep database scans and export payloads predictable.
 */
export function assertMaxDateRange(
  startInput?: string | Date,
  endInput?: string | Date,
  maxDays: number = MAX_EXPORT_RANGE_DAYS,
): { start?: Date; end?: Date } {
  const start = resolveDateInput(startInput);
  const end = resolveDateInput(endInput);

  if (startInput && !start) {
    throw new BadRequestException('Invalid startDate parameter');
  }
  if (endInput && !end) {
    throw new BadRequestException('Invalid endDate parameter');
  }

  if (start && end) {
    if (end.getTime() < start.getTime()) {
      throw new BadRequestException('startDate must be on or before endDate');
    }
    const diffDays = (end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24);
    if (diffDays > maxDays) {
      throw new BadRequestException(
        `Export date range cannot exceed 6 months (${maxDays} days)`,
      );
    }
  }

  return { start, end };
}

function compareExportValues(
  aRaw: any,
  bRaw: any,
  col: ExportColumn | undefined,
): number {
  const aEmpty = aRaw === null || aRaw === undefined || aRaw === '';
  const bEmpty = bRaw === null || bRaw === undefined || bRaw === '';
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1;
  if (bEmpty) return -1;

  if (col?.type === 'date' || aRaw instanceof Date || bRaw instanceof Date) {
    const aTime = resolveDateInput(aRaw)?.getTime() ?? Number.NaN;
    const bTime = resolveDateInput(bRaw)?.getTime() ?? Number.NaN;
    if (!Number.isNaN(aTime) && !Number.isNaN(bTime)) {
      return aTime - bTime;
    }
  }

  if (col?.type === 'number' || col?.type === 'currency') {
    const aNum = Number(aRaw);
    const bNum = Number(bRaw);
    if (Number.isFinite(aNum) && Number.isFinite(bNum)) {
      return aNum - bNum;
    }
  }

  return String(aRaw).localeCompare(String(bRaw), undefined, {
    numeric: true,
    sensitivity: 'base',
  });
}

/**
 * Applies user-selected sorting and row-limit controls consistently to both
 * sync (< 500 rows) and async (>= 500 rows) export datasets.
 */
export function applyDatasetControls(
  dataset: ExportDataset,
  query: { sortBy?: string; sortOrder?: string; limit?: number | string },
): ExportDataset {
  let rows = [...dataset.rows];
  const notes: string[] = [];

  if (query.sortBy) {
    const sortCol = dataset.columns.find((c) => c.key === query.sortBy);
    if (sortCol) {
      const direction = query.sortOrder === 'desc' ? -1 : 1;
      rows.sort((a, b) => {
        const cmp = compareExportValues(a[sortCol.key], b[sortCol.key], sortCol);
        return cmp * direction;
      });
      notes.push(`Sorted by ${sortCol.header} (${direction === 1 ? 'ASC' : 'DESC'})`);
    }
  }

  const numericLimit = Number(query.limit);
  if (Number.isFinite(numericLimit) && numericLimit > 0) {
    const clampedLimit = Math.min(Math.floor(numericLimit), 50000);
    rows = rows.slice(0, clampedLimit);
    notes.push(`Limit: ${clampedLimit} rows`);
  }

  const combinedSubtitle = [dataset.subtitle, ...notes]
    .filter(Boolean)
    .join(' · ');

  return {
    ...dataset,
    subtitle: combinedSubtitle || undefined,
    rows,
  };
}

/**
 * Pitfall 2 protection: preserve genuine JS Date instances (so Excel treats dates
 * numerically for sorting/filtering) and coerce numbers cleanly.
 */
export function normalizeExcelCellValue(col: ExportColumn, raw: any): any {
  if (raw === null || raw === undefined || raw === '') {
    return '';
  }

  if (col.type === 'date' || raw instanceof Date) {
    const dt = resolveDateInput(raw);
    return dt ?? String(raw);
  }

  if (col.type === 'number' || col.type === 'currency') {
    const num = Number(raw);
    return Number.isFinite(num) ? num : raw;
  }

  return String(raw);
}

function formatPdfCellValue(col: ExportColumn, raw: any): string {
  if (raw === null || raw === undefined || raw === '') {
    return '—';
  }
  if (col.type === 'date' || raw instanceof Date) {
    const dt = resolveDateInput(raw);
    if (dt) {
      return dt.toLocaleDateString('en-GB', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      });
    }
  }
  if (col.type === 'currency') {
    const num = Number(raw);
    if (Number.isFinite(num)) {
      return `INR ${num.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
    }
  }
  return String(raw);
}

function buildWorksheetHeaderColumns(columns: ExportColumn[]) {
  return columns.map((col) => ({
    header: col.header,
    key: col.key,
    width: Math.max(col.width || 16, col.header.length + 4),
    style:
      col.type === 'date'
        ? { numFmt: col.numFmt || 'dd-mm-yyyy' }
        : col.type === 'currency'
        ? { numFmt: col.numFmt || '#,##0.00' }
        : col.numFmt
        ? { numFmt: col.numFmt }
        : undefined,
  }));
}

function styleHeaderRow(row: any): void {
  row.height = 24;
  row.eachCell((cell: any) => {
    cell.font = { bold: true, size: 11, color: { argb: 'FFFFFFFF' } };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF4CAF50' },
    };
    cell.alignment = { vertical: 'middle', horizontal: 'left' };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FFD1D5DB' } },
      bottom: { style: 'thin', color: { argb: 'FFD1D5DB' } },
      left: { style: 'thin', color: { argb: 'FFD1D5DB' } },
      right: { style: 'thin', color: { argb: 'FFD1D5DB' } },
    };
  });
}

function applyRowCellFormats(row: any, columns: ExportColumn[]): void {
  columns.forEach((col, index) => {
    const cell = row.getCell(index + 1);
    if (col.type === 'date' && cell.value instanceof Date) {
      cell.numFmt = col.numFmt || 'dd-mm-yyyy';
    } else if (col.type === 'currency' && typeof cell.value === 'number') {
      cell.numFmt = col.numFmt || '#,##0.00';
    }
    cell.alignment = { vertical: 'middle', wrapText: false };
  });
}

/**
 * Rule 1 (Sync < 500 rows): In-memory ExcelJS Buffer generation with styling & real dates.
 */
export async function renderExcelBuffer(dataset: ExportDataset): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'EduCore School ERP';
  workbook.created = new Date();

  const sheetTitle = (dataset.sheetName || dataset.title || 'Report')
    .replace(/[*?:\\/[\]]/g, '')
    .slice(0, 31);
  const worksheet = workbook.addWorksheet(sheetTitle || 'Report');

  worksheet.columns = buildWorksheetHeaderColumns(dataset.columns);

  const titleRow = worksheet.insertRow(1, [dataset.title]);
  titleRow.font = { bold: true, size: 14, color: { argb: 'FF1E293B' } };
  const subtitleRow = worksheet.insertRow(2, [
    dataset.subtitle || `Generated on ${new Date().toLocaleDateString('en-GB')}`,
  ]);
  subtitleRow.font = { italic: true, size: 10, color: { argb: 'FF64748B' } };

  const headerRow = worksheet.getRow(3);
  styleHeaderRow(headerRow);

  for (const rawRow of dataset.rows) {
    const normalizedRow: Record<string, any> = {};
    for (const col of dataset.columns) {
      normalizedRow[col.key] = normalizeExcelCellValue(col, rawRow[col.key]);
    }
    const addedRow = worksheet.addRow(normalizedRow);
    applyRowCellFormats(addedRow, dataset.columns);
  }

  if (dataset.columns.length > 1) {
    worksheet.mergeCells(1, 1, 1, dataset.columns.length);
    worksheet.mergeCells(2, 1, 2, dataset.columns.length);
  }

  const rawBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);
}

/**
 * Rule 2 (Async >= 500 rows): Streaming ExcelJS WorkbookWriter to disk so large exports
 * do not spike Node.js heap memory.
 */
export async function streamExcelToFile(
  dataset: ExportDataset,
  filePath: string,
  onProgress?: (progress: JobProgressSnapshot) => Promise<void>,
): Promise<void> {
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
    filename: filePath,
    useStyles: true,
    useSharedStrings: false,
  });

  const sheetTitle = (dataset.sheetName || dataset.title || 'Report')
    .replace(/[*?:\\/[\]]/g, '')
    .slice(0, 31);
  const worksheet = workbook.addWorksheet(sheetTitle || 'Report');
  worksheet.columns = buildWorksheetHeaderColumns(dataset.columns);

  const headerRow = worksheet.getRow(1);
  styleHeaderRow(headerRow);
  headerRow.commit();

  const total = dataset.rows.length;
  for (let i = 0; i < total; i += 1) {
    const rawRow = dataset.rows[i];
    const normalizedRow: Record<string, any> = {};
    for (const col of dataset.columns) {
      normalizedRow[col.key] = normalizeExcelCellValue(col, rawRow[col.key]);
    }
    const row = worksheet.addRow(normalizedRow);
    applyRowCellFormats(row, dataset.columns);
    row.commit();

    if ((i + 1) % 100 === 0 || i === total - 1) {
      if (onProgress && total > 0) {
        const pct = Math.min(95, 10 + Math.round(((i + 1) / total) * 85));
        await onProgress({
          percentage: pct,
          processedRows: i + 1,
          totalRows: total,
          stage: `Writing Excel rows (${i + 1}/${total})`,
        });
      }
      await yieldEventLoop();
    }
  }

  await worksheet.commit();
  await workbook.commit();
}

function drawPdfTable(doc: any, dataset: ExportDataset): void {
  const pageLeft = doc.page.margins.left;
  const usableWidth =
    doc.page.width - doc.page.margins.left - doc.page.margins.right;

  doc
    .font('Helvetica-Bold')
    .fontSize(16)
    .fillColor('#0F172A')
    .text(dataset.title, pageLeft, doc.page.margins.top, {
      width: usableWidth,
      align: 'left',
    });

  doc
    .font('Helvetica')
    .fontSize(9)
    .fillColor('#64748B')
    .text(
      dataset.subtitle ||
        `Generated on ${new Date().toLocaleDateString('en-GB')} · Total records: ${dataset.rows.length}`,
      pageLeft,
      doc.y + 2,
      { width: usableWidth, align: 'left' },
    );

  doc.moveDown(0.8);

  const totalWeight = dataset.columns.reduce(
    (sum, col) => sum + (col.width || 16),
    0,
  );
  const colWidths = dataset.columns.map(
    (col) => ((col.width || 16) / Math.max(totalWeight, 1)) * usableWidth,
  );

  const headerHeight = 24;
  const rowHeight = 20;
  const pageBottom = doc.page.height - doc.page.margins.bottom - 20;

  const drawHeader = (startY: number): number => {
    doc.save();
    doc.rect(pageLeft, startY, usableWidth, headerHeight).fill('#1E293B');
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#FFFFFF');

    let x = pageLeft;
    dataset.columns.forEach((col, i) => {
      doc.text(col.header, x + 5, startY + 7, {
        width: Math.max(20, colWidths[i] - 10),
        ellipsis: true,
        lineBreak: false,
      });
      x += colWidths[i];
    });
    doc.restore();
    return startY + headerHeight;
  };

  let currentY = drawHeader(doc.y);

  if (dataset.rows.length === 0) {
    doc
      .font('Helvetica')
      .fontSize(10)
      .fillColor('#64748B')
      .text('No records found for the selected criteria.', pageLeft, currentY + 14);
    return;
  }

  dataset.rows.forEach((row, idx) => {
    if (currentY + rowHeight > pageBottom) {
      doc.addPage();
      currentY = drawHeader(doc.page.margins.top);
    }

    if (idx % 2 === 1) {
      doc.save();
      doc.rect(pageLeft, currentY, usableWidth, rowHeight).fill('#F8FAFC');
      doc.restore();
    }

    doc
      .strokeColor('#E2E8F0')
      .lineWidth(0.5)
      .moveTo(pageLeft, currentY + rowHeight)
      .lineTo(pageLeft + usableWidth, currentY + rowHeight)
      .stroke();

    doc.font('Helvetica').fontSize(8.5).fillColor('#0F172A');
    let x = pageLeft;
    dataset.columns.forEach((col, i) => {
      const value = formatPdfCellValue(col, row[col.key]);
      doc.text(value, x + 5, currentY + 6, {
        width: Math.max(20, colWidths[i] - 10),
        ellipsis: true,
        lineBreak: false,
      });
      x += colWidths[i];
    });

    currentY += rowHeight;
  });
}

async function writePdfToStream(
  dataset: ExportDataset,
  targetStream: Writable,
): Promise<void> {
  const layout = dataset.columns.length > 5 ? 'landscape' : 'portrait';

  await new Promise<void>(async (resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout, margin: 36 });
    targetStream.on('finish', resolve);
    targetStream.on('error', reject);
    doc.on('error', reject);
    doc.pipe(targetStream);

    try {
      if (dataset.customPdfDraw) {
        await dataset.customPdfDraw(doc);
      } else {
        drawPdfTable(doc, dataset);
      }
      doc.end();
    } catch (err) {
      doc.end();
      reject(err);
    }
  });
}

export async function renderPdfBuffer(dataset: ExportDataset): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const collector = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
  });

  await writePdfToStream(dataset, collector);
  return Buffer.concat(chunks);
}

export async function renderPdfToFile(
  dataset: ExportDataset,
  filePath: string,
): Promise<void> {
  const fileStream = fs.createWriteStream(filePath);
  await writePdfToStream(dataset, fileStream);
}

export function findBrowserExecutablePath(): string | undefined {
  for (const candidate of BROWSER_CANDIDATE_PATHS) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function renderWithPuppeteer<T>(
  html: string,
  pdfOptions: Record<string, any>,
  fallbackFn?: () => Promise<T>,
  mapResult?: (bufOrUndefined: Uint8Array | undefined) => T,
): Promise<T> {
  let browser: any = null;
  let page: any = null;

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const puppeteer = require('puppeteer');
    const executablePath = findBrowserExecutablePath();

    browser = await puppeteer.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });

    page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'domcontentloaded' });
    const result = await page.pdf({
      format: 'A4',
      printBackground: true,
      margin: { top: '16mm', right: '14mm', bottom: '16mm', left: '14mm' },
      ...pdfOptions,
    });
    return mapResult ? mapResult(result) : (result as unknown as T);
  } catch (err: any) {
    logger.warn(
      `Puppeteer HTML-to-PDF unavailable (${err?.message || 'browser launch failed'}). Using PDFKit fallback.`,
    );
    if (!fallbackFn) {
      throw err;
    }
    return fallbackFn();
  } finally {
    if (page) {
      await page.close().catch(() => undefined);
    }
    if (browser) {
      await browser.close().catch(() => undefined);
    }
  }
}

/**
 * Pitfall 1 protection: render complex HTML documents with Puppeteer strictly inside
 * a try/finally lifecycle that closes both Page and Browser instances.
 * Falls back cleanly to PDFKit if headless Chromium cannot launch in this host environment.
 */
export async function renderHtmlPdfToFile(
  html: string,
  filePath: string,
  fallbackDataset?: ExportDataset,
): Promise<'puppeteer' | 'pdfkit-fallback'> {
  return renderWithPuppeteer<'puppeteer' | 'pdfkit-fallback'>(
    html,
    { path: filePath },
    fallbackDataset
      ? async () => {
          await renderPdfToFile(fallbackDataset, filePath);
          return 'pdfkit-fallback';
        }
      : undefined,
    () => 'puppeteer',
  );
}

export async function renderHtmlPdfBuffer(
  html: string,
  fallbackDataset?: ExportDataset,
): Promise<Buffer> {
  return renderWithPuppeteer<Buffer>(
    html,
    {},
    fallbackDataset ? () => renderPdfBuffer(fallbackDataset) : undefined,
    (pdfUint8) => (Buffer.isBuffer(pdfUint8) ? pdfUint8 : Buffer.from(pdfUint8 || [])),
  );
}
