import { BadRequestException } from '@nestjs/common';
import * as zlib from 'zlib';
import { parseStringPromise } from 'xml2js';

export const MAX_SPREADSHEET_SIZE_BYTES = 5 * 1024 * 1024; // 5MB

export interface ParsedSpreadsheetResult {
  headers: string[];
  rows: Array<{ rowNumber: number; data: Record<string, string> }>;
}

const HEADER_ALIASES: Record<string, string> = {
  firstname: 'firstName',
  first_name: 'firstName',
  'first name': 'firstName',
  lastname: 'lastName',
  last_name: 'lastName',
  'last name': 'lastName',
  email: 'email',
  'email address': 'email',
  phone: 'phone',
  'phone number': 'phone',
  mobile: 'phone',
  'mobile number': 'phone',
  rollnumber: 'rollNumber',
  roll_number: 'rollNumber',
  rollno: 'rollNumber',
  roll_no: 'rollNumber',
  'roll number': 'rollNumber',
  'roll no': 'rollNumber',
  gender: 'gender',
  dob: 'dob',
  dateofbirth: 'dob',
  date_of_birth: 'dob',
  'date of birth': 'dob',
  admissiondate: 'admissionDate',
  admission_date: 'admissionDate',
  'admission date': 'admissionDate',
  class: 'className',
  classname: 'className',
  class_name: 'className',
  'class name': 'className',
  classid: 'classId',
  class_id: 'classId',
  section: 'sectionName',
  sectionname: 'sectionName',
  section_name: 'sectionName',
  'section name': 'sectionName',
  sectionid: 'sectionId',
  section_id: 'sectionId',
  password: 'password',
  qualification: 'qualification',
  experience: 'experience',
  'experience (years)': 'experience',
  parentemail: 'parentEmail',
  'parent email': 'parentEmail',
  parentphone: 'parentPhone',
  'parent phone': 'parentPhone',
};

export function canonicalizeHeaderName(rawHeader: string): string {
  const cleaned = String(rawHeader || '')
    .replace(/^\uFEFF/, '')
    .trim();
  const lookup = cleaned.toLowerCase().replace(/\s+/g, ' ');
  return HEADER_ALIASES[lookup] || cleaned;
}

export function normalizeDateCell(raw: string, isDateField = false): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';

  // Excel 1900 serial date (numeric string between 1000 and 80000)
  if (isDateField && /^\d+(\.\d+)?$/.test(trimmed)) {
    const serial = Number(trimmed);
    if (serial > 1000 && serial < 80000) {
      const utcMs = Math.round((serial - 25569) * 86400 * 1000);
      const dt = new Date(utcMs);
      if (!Number.isNaN(dt.getTime())) {
        return dt.toISOString().split('T')[0];
      }
    }
  }

  return trimmed;
}

/**
 * RFC-4180 compliant CSV parser supporting quoted commas, escaped quotes, BOM, and CRLF/LF.
 */
export function parseCsvMatrix(csvText: string): string[][] {
  const text = csvText.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        currentCell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        currentCell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(currentCell.trim());
      currentCell = '';
    } else if (ch === '\r' && next === '\n') {
      currentRow.push(currentCell.trim());
      if (currentRow.some((cell) => cell !== '')) {
        rows.push(currentRow);
      }
      currentRow = [];
      currentCell = '';
      i += 1;
    } else if (ch === '\n' || ch === '\r') {
      currentRow.push(currentCell.trim());
      if (currentRow.some((cell) => cell !== '')) {
        rows.push(currentRow);
      }
      currentRow = [];
      currentCell = '';
    } else {
      currentCell += ch;
    }
  }

  if (currentCell !== '' || currentRow.length > 0) {
    currentRow.push(currentCell.trim());
    if (currentRow.some((cell) => cell !== '')) {
      rows.push(currentRow);
    }
  }

  return rows;
}

function columnLettersToIndex(ref: string): number {
  const letters = ref.replace(/[^A-Z]/gi, '').toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, col - 1);
}

/**
 * Extracts files from an OpenXML (.xlsx) ZIP buffer using ZIP Central Directory headers + zlib.
 */
function extractZipEntries(zipBuffer: Buffer): Map<string, Buffer> {
  // Locate End of Central Directory signature (PK\x05\x06 = 0x06054b50)
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuffer.length - 65558);
  for (let i = zipBuffer.length - 22; i >= minOffset; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset < 0) {
    throw new BadRequestException('Invalid .xlsx archive structure');
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  const files = new Map<string, Buffer>();

  let ptr = centralDirOffset;
  for (let idx = 0; idx < totalEntries && ptr + 46 <= zipBuffer.length; idx += 1) {
    if (zipBuffer.readUInt32LE(ptr) !== 0x02014b50) break;

    const compressionMethod = zipBuffer.readUInt16LE(ptr + 10);
    const compressedSize = zipBuffer.readUInt32LE(ptr + 20);
    const fileNameLen = zipBuffer.readUInt16LE(ptr + 28);
    const extraLen = zipBuffer.readUInt16LE(ptr + 30);
    const commentLen = zipBuffer.readUInt16LE(ptr + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(ptr + 42);

    const fileName = zipBuffer
      .subarray(ptr + 46, ptr + 46 + fileNameLen)
      .toString('utf8');

    ptr += 46 + fileNameLen + extraLen + commentLen;

    if (fileName.endsWith('/') || localHeaderOffset + 30 > zipBuffer.length) {
      continue;
    }

    if (zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;
    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compressedSlice = zipBuffer.subarray(dataStart, dataStart + compressedSize);

    let fileData: Buffer;
    if (compressionMethod === 0) {
      fileData = compressedSlice;
    } else if (compressionMethod === 8) {
      fileData = zlib.inflateRawSync(compressedSlice);
    } else {
      continue;
    }

    files.set(fileName.replace(/^\/+/, ''), fileData);
  }

  return files;
}

function extractXmlTextValue(node: any): string {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractXmlTextValue).join('');
  if (typeof node === 'object') {
    if (node._ !== undefined) return String(node._);
    if (node.t !== undefined) return extractXmlTextValue(node.t);
    if (node.r !== undefined) return extractXmlTextValue(node.r);
  }
  return '';
}

export async function parseXlsxMatrix(buffer: Buffer): Promise<string[][]> {
  const entries = extractZipEntries(buffer);

  // Shared strings table
  const sharedStrings: string[] = [];
  const sharedStringsBuf = entries.get('xl/sharedStrings.xml');
  if (sharedStringsBuf) {
    const parsed = await parseStringPromise(sharedStringsBuf.toString('utf8'));
    const siList = parsed?.sst?.si || [];
    for (const si of siList) {
      sharedStrings.push(extractXmlTextValue(si));
    }
  }

  // Locate first worksheet (default xl/worksheets/sheet1.xml)
  const worksheetBuf =
    entries.get('xl/worksheets/sheet1.xml') ||
    Array.from(entries.entries()).find(([name]) =>
      /^xl\/worksheets\/sheet\d*\.xml$/i.test(name),
    )?.[1];

  if (!worksheetBuf) {
    throw new BadRequestException('No worksheet found in uploaded Excel file');
  }

  const sheetXml = await parseStringPromise(worksheetBuf.toString('utf8'));
  const xmlRows = sheetXml?.worksheet?.sheetData?.[0]?.row || [];

  const matrix: string[][] = [];
  for (const rowNode of xmlRows) {
    const cells = rowNode?.c || [];
    const rowArr: string[] = [];
    for (let idx = 0; idx < cells.length; idx += 1) {
      const cell = cells[idx];
      const ref = cell?.$?.r || '';
      const type = cell?.$?.t || '';
      const colIdx = ref ? columnLettersToIndex(ref) : idx;

      while (rowArr.length < colIdx) {
        rowArr.push('');
      }

      let value = '';
      if (type === 's') {
        const ssIndex = Number(cell?.v?.[0]);
        value = Number.isInteger(ssIndex) ? sharedStrings[ssIndex] ?? '' : '';
      } else if (type === 'inlineStr') {
        value = extractXmlTextValue(cell?.is);
      } else if (type === 'b') {
        value = cell?.v?.[0] === '1' ? 'true' : 'false';
      } else {
        value = cell?.v?.[0] !== undefined ? String(cell.v[0]) : '';
      }

      rowArr[colIdx] = value.trim();
    }

    if (rowArr.some((v) => v !== '')) {
      matrix.push(rowArr);
    }
  }

  return matrix;
}

export function matrixToParsedRecords(matrix: string[][]): ParsedSpreadsheetResult {
  if (!matrix || matrix.length < 2) {
    throw new BadRequestException(
      'Uploaded spreadsheet must contain a header row and at least one data row',
    );
  }

  const rawHeaders = matrix[0];
  const canonicalHeaders = rawHeaders.map(canonicalizeHeaderName);

  const rows: Array<{ rowNumber: number; data: Record<string, string> }> = [];
  for (let i = 1; i < matrix.length; i += 1) {
    const rawRow = matrix[i];
    if (!rawRow || rawRow.every((cell) => !String(cell || '').trim())) continue;

    const record: Record<string, string> = {};
    canonicalHeaders.forEach((header, colIdx) => {
      if (!header) return;
      const isDateField = header === 'dob' || header === 'admissionDate';
      record[header] = normalizeDateCell(rawRow[colIdx] ?? '', isDateField);
    });

    rows.push({
      rowNumber: i + 1, // 1-based Excel/CSV row number (Row 1 = Header)
      data: record,
    });
  }

  if (rows.length === 0) {
    throw new BadRequestException('No student/teacher data rows found in file');
  }

  return {
    headers: canonicalHeaders.filter(Boolean),
    rows,
  };
}

export async function parseSpreadsheetUpload(file: {
  originalname?: string;
  mimetype?: string;
  size?: number;
  buffer?: Buffer;
}): Promise<ParsedSpreadsheetResult> {
  if (!file || !file.buffer || file.buffer.length === 0) {
    throw new BadRequestException('Spreadsheet file is required');
  }

  const size = file.size ?? file.buffer.length;
  if (size > MAX_SPREADSHEET_SIZE_BYTES) {
    throw new BadRequestException('Spreadsheet size must not exceed 5MB');
  }

  const name = (file.originalname || '').toLowerCase();
  const isZipXlsx =
    file.buffer.length >= 4 &&
    file.buffer[0] === 0x50 &&
    file.buffer[1] === 0x4b &&
    file.buffer[2] === 0x03 &&
    file.buffer[3] === 0x04;

  if (name.endsWith('.xlsx') || isZipXlsx) {
    const matrix = await parseXlsxMatrix(file.buffer);
    return matrixToParsedRecords(matrix);
  }

  if (name.endsWith('.csv') || (file.mimetype || '').includes('csv')) {
    const csvText = file.buffer.toString('utf8');
    const matrix = parseCsvMatrix(csvText);
    return matrixToParsedRecords(matrix);
  }

  if (name.endsWith('.xls')) {
    throw new BadRequestException(
      'Legacy binary .xls is not supported; please save as .xlsx (Excel) or .csv and re-upload',
    );
  }

  throw new BadRequestException(
    'Invalid spreadsheet type. Only .xlsx (Excel) and .csv files are allowed',
  );
}

export function buildSpreadsheetTemplateCsv(entity: 'students' | 'teachers'): string {
  if (entity === 'teachers') {
    const headers = [
      'firstName',
      'lastName',
      'email',
      'phone',
      'qualification',
      'experience',
      'password',
    ];
    const sample = [
      'Ananya',
      'Verma',
      'ananya.verma@school.edu',
      '9876543210',
      'M.Sc Mathematics B.Ed',
      '6',
      'Teacher@123',
    ];
    return `\uFEFF${headers.join(',')}\n${sample.join(',')}\n`;
  }

  const headers = [
    'firstName',
    'lastName',
    'email',
    'phone',
    'rollNumber',
    'gender',
    'dob',
    'admissionDate',
    'className',
    'sectionName',
    'parentEmail',
    'parentPhone',
  ];
  const sample = [
    'Aarav',
    'Sharma',
    'aarav.sharma@school.edu',
    '9876543211',
    'ROLL-2026-101',
    'MALE',
    '2012-05-14',
    '2026-04-01',
    'Class 10th',
    'A',
    'parent.sharma@gmail.com',
    '9876543212',
  ];
  return `\uFEFF${headers.join(',')}\n${sample.join(',')}\n`;
}
