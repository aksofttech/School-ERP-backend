import * as fs from 'fs';
import { Writable } from 'stream';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PDFDocument = require('pdfkit');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const QRCode = require('qrcode');

/**
 * Standard ISO/IEC 7810 ID-1 (CR80 PVC Card): 85.60 mm x 53.98 mm (3.375" x 2.125")
 * 1 inch = 25.4 mm = 72 PDF points
 */
export const MM_TO_PT = 72 / 25.4;
export const CR80_WIDTH_MM = 85.6;
export const CR80_HEIGHT_MM = 53.98;
export const CR80_WIDTH_PT = Number((CR80_WIDTH_MM * MM_TO_PT).toFixed(3));
export const CR80_HEIGHT_PT = Number((CR80_HEIGHT_MM * MM_TO_PT).toFixed(3));

export interface Cr80IdCardData {
  studentId: string;
  studentName: string;
  rollNumber: string;
  className: string;
  bloodGroup?: string;
  parentName?: string;
  contactPhone?: string;
  schoolName: string;
  schoolCode: string;
  schoolAddress?: string;
  academicYear?: string;
  photoPath?: string | null;
  photoBuffer?: Buffer | null;
}

export interface AdmitCardPdfData {
  formId: string;
  studentId: string;
  studentName: string;
  rollNumber: string;
  className: string;
  parentName?: string;
  bloodGroup?: string;
  schoolName: string;
  schoolCode: string;
  schoolAddress?: string;
  examName: string;
  examType?: string;
  examDateLabel: string;
  timeSlot: string;
  roomNumber: string;
  seatNumber: string;
  subjects: Array<{
    subject: string;
    date: string;
    timeSlot: string;
    roomNumber: string;
    maxMarks?: number;
  }>;
  verifyUrl: string;
  photoPath?: string | null;
  photoBuffer?: Buffer | null;
}

export async function generateQrPngBuffer(payload: string): Promise<Buffer> {
  return QRCode.toBuffer(payload, {
    type: 'png',
    width: 240,
    margin: 1,
    errorCorrectionLevel: 'M',
    color: {
      dark: '#0F172A',
      light: '#FFFFFF',
    },
  });
}

function initialsOf(name: string): string {
  return String(name || 'ST')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0].toUpperCase())
    .join('');
}

/**
 * Draws one exact CR80 (85.60 x 53.98 mm) ID Card page using precise millimeter coordinates
 * so PVC card printers never suffer browser HTML margin shifts or aspect-ratio distortion.
 */
export async function drawCr80IdCardPage(
  doc: any,
  card: Cr80IdCardData,
): Promise<void> {
  doc.addPage({
    size: [CR80_WIDTH_PT, CR80_HEIGHT_PT],
    margin: 0,
  });

  const m = MM_TO_PT;
  const W = CR80_WIDTH_PT;
  const H = CR80_HEIGHT_PT;

  // Card clean background & border
  doc.rect(0, 0, W, H).fill('#FFFFFF');

  // Header band (0 to 12.2 mm)
  doc.rect(0, 0, W, 11.2 * m).fill('#1E293B');
  doc.rect(0, 11.2 * m, W, 1.1 * m).fill('#4F46E5');

  // School Emblem / Logo circle on top-left
  doc.circle(6.8 * m, 5.6 * m, 3.3 * m).fill('#FFFFFF');
  doc
    .font('Helvetica-Bold')
    .fontSize(6.5)
    .fillColor('#4F46E5')
    .text(initialsOf(card.schoolCode || card.schoolName), 3.6 * m, 4.3 * m, {
      width: 6.4 * m,
      align: 'center',
      lineBreak: false,
    });

  // School Name & ID Header
  doc
    .font('Helvetica-Bold')
    .fontSize(7.6)
    .fillColor('#FFFFFF')
    .text(card.schoolName.toUpperCase(), 11.8 * m, 2.3 * m, {
      width: 69 * m,
      ellipsis: true,
      lineBreak: false,
    });
  doc
    .font('Helvetica')
    .fontSize(5.4)
    .fillColor('#CBD5E1')
    .text(
      `STUDENT IDENTITY CARD · ${card.academicYear || new Date().getFullYear()}`,
      11.8 * m,
      6.4 * m,
      { width: 69 * m, lineBreak: false },
    );

  // Left Portrait Photo Box (exact 1 : 1.2 ratio -> 18mm x 21.6mm)
  const photoX = 4.0 * m;
  const photoY = 14.5 * m;
  const photoW = 18.0 * m;
  const photoH = 21.6 * m;

  doc
    .roundedRect(photoX - 0.5, photoY - 0.5, photoW + 1, photoH + 1, 2)
    .fill('#F1F5F9');

  if (card.photoBuffer && Buffer.isBuffer(card.photoBuffer)) {
    doc.image(card.photoBuffer, photoX, photoY, {
      fit: [photoW, photoH],
      align: 'center',
      valign: 'center',
    });
  } else if (card.photoPath && fs.existsSync(card.photoPath)) {
    doc.image(card.photoPath, photoX, photoY, {
      fit: [photoW, photoH],
      align: 'center',
      valign: 'center',
    });
  } else {
    doc
      .font('Helvetica-Bold')
      .fontSize(12)
      .fillColor('#64748B')
      .text(initialsOf(card.studentName), photoX, photoY + 7.5 * m, {
        width: photoW,
        align: 'center',
        lineBreak: false,
      });
  }
  doc
    .roundedRect(photoX, photoY, photoW, photoH, 2)
    .lineWidth(0.75)
    .stroke('#CBD5E1');

  // Center Details Block
  const infoX = 24.2 * m;
  const infoW = 40.2 * m;

  doc
    .font('Helvetica-Bold')
    .fontSize(8.5)
    .fillColor('#0F172A')
    .text(card.studentName.toUpperCase(), infoX, 14.4 * m, {
      width: infoW,
      ellipsis: true,
      lineBreak: false,
    });

  doc
    .font('Helvetica-Bold')
    .fontSize(6.5)
    .fillColor('#4F46E5')
    .text(`Class: ${card.className}`, infoX, 19.3 * m, {
      width: infoW,
      ellipsis: true,
      lineBreak: false,
    });

  doc
    .font('Helvetica')
    .fontSize(6.2)
    .fillColor('#334155')
    .text(`Roll No: ${card.rollNumber}`, infoX, 23.0 * m, {
      width: infoW,
      ellipsis: true,
      lineBreak: false,
    });

  // Blood Group Badge
  const bloodLabel = card.bloodGroup || 'N/A';
  doc
    .font('Helvetica-Bold')
    .fontSize(6.0)
    .fillColor('#BE123C')
    .text(`Blood Group: ${bloodLabel}`, infoX, 26.8 * m, {
      width: infoW,
      ellipsis: true,
      lineBreak: false,
    });

  doc
    .font('Helvetica')
    .fontSize(5.9)
    .fillColor('#334155')
    .text(`Parent: ${card.parentName || 'Guardian'}`, infoX, 30.6 * m, {
      width: infoW,
      ellipsis: true,
      lineBreak: false,
    });

  doc
    .font('Helvetica')
    .fontSize(5.8)
    .fillColor('#475569')
    .text(`Tel: ${card.contactPhone || 'N/A'}`, infoX, 34.4 * m, {
      width: infoW,
      ellipsis: true,
      lineBreak: false,
    });

  // Right QR Code (15.5mm x 15.5mm)
  const qrPayload = JSON.stringify({
    type: 'ID_CARD',
    studentId: card.studentId,
    rollNumber: card.rollNumber,
    schoolCode: card.schoolCode,
  });
  const qrBuf = await generateQrPngBuffer(qrPayload);
  const qrSize = 15.5 * m;
  const qrX = 66.2 * m;
  const qrY = 14.6 * m;

  doc
    .roundedRect(qrX - 0.8 * m, qrY - 0.8 * m, qrSize + 1.6 * m, qrSize + 1.6 * m, 2)
    .lineWidth(0.5)
    .stroke('#E2E8F0');
  doc.image(qrBuf, qrX, qrY, { width: qrSize, height: qrSize });

  doc
    .font('Helvetica-Bold')
    .fontSize(4.8)
    .fillColor('#64748B')
    .text('VERIFY / GATE QR', qrX - 1.5 * m, 31.5 * m, {
      width: qrSize + 3 * m,
      align: 'center',
      lineBreak: false,
    });

  // Bottom Footer Strip (43mm to 53.98mm)
  doc.rect(0, 43.2 * m, W, H - 43.2 * m).fill('#F8FAFC');
  doc
    .moveTo(0, 43.2 * m)
    .lineTo(W, 43.2 * m)
    .lineWidth(0.5)
    .stroke('#E2E8F0');

  doc
    .font('Helvetica')
    .fontSize(5.2)
    .fillColor('#64748B')
    .text(
      card.schoolAddress ? card.schoolAddress.slice(0, 62) : `Code: ${card.schoolCode}`,
      4.0 * m,
      45.2 * m,
      { width: 46 * m, ellipsis: true, lineBreak: false },
    );

  doc
    .moveTo(57 * m, 48.0 * m)
    .lineTo(81.5 * m, 48.0 * m)
    .lineWidth(0.5)
    .stroke('#94A3B8');
  doc
    .font('Helvetica-Bold')
    .fontSize(5.0)
    .fillColor('#334155')
    .text('Principal Signature', 57 * m, 48.8 * m, {
      width: 24.5 * m,
      align: 'center',
      lineBreak: false,
    });
}

/**
 * Draws one formal A4 Examination Admit Card page with Photo, Room & Seat,
 * Subject Schedule Table, Principal Seal/Sign block, and Dynamic QR Verification Code.
 */
export async function drawAdmitCardPage(
  doc: any,
  admit: AdmitCardPdfData,
): Promise<void> {
  doc.addPage({ size: 'A4', margin: 36 });

  const left = 36;
  const pageWidth = doc.page.width - 72;

  // Outer card frame
  doc
    .roundedRect(left - 6, 30, pageWidth + 12, doc.page.height - 60, 8)
    .lineWidth(1.2)
    .stroke('#CBD5E1');

  // Header Banner
  doc.rect(left, 38, pageWidth, 62).fill('#1E293B');
  doc
    .font('Helvetica-Bold')
    .fontSize(17)
    .fillColor('#FFFFFF')
    .text(admit.schoolName.toUpperCase(), left + 12, 48, {
      width: pageWidth - 24,
      align: 'center',
    });
  doc
    .font('Helvetica')
    .fontSize(9.5)
    .fillColor('#CBD5E1')
    .text(
      admit.schoolAddress || `Institution Code: ${admit.schoolCode}`,
      left + 12,
      70,
      { width: pageWidth - 24, align: 'center' },
    );

  // Title strip
  doc.rect(left, 102, pageWidth, 26).fill('#EEF2FF');
  doc
    .font('Helvetica-Bold')
    .fontSize(12)
    .fillColor('#4338CA')
    .text(
      `OFFICIAL EXAMINATION ADMIT CARD — ${admit.examName.toUpperCase()}`,
      left + 10,
      109,
      { width: pageWidth - 20, align: 'center' },
    );

  // Student Profile + Photo + Dynamic QR Row
  const infoTop = 142;
  const infoWidth = pageWidth - 190;

  const details: Array<[string, string]> = [
    ['Student Name', admit.studentName],
    ['Roll Number', admit.rollNumber],
    ['Class & Section', admit.className],
    ['Parent / Guardian', admit.parentName || 'N/A'],
    ['Exam Hall / Room', `${admit.roomNumber}  (Seat: ${admit.seatNumber})`],
    ['Default Time Slot', admit.timeSlot],
    ['Admit Ref ID', `ADM-${admit.formId.slice(0, 8).toUpperCase()}`],
  ];

  let y = infoTop;
  for (const [label, val] of details) {
    doc
      .font('Helvetica-Bold')
      .fontSize(9.5)
      .fillColor('#475569')
      .text(`${label}:`, left + 6, y, { width: 110 });
    doc
      .font('Helvetica-Bold')
      .fontSize(10)
      .fillColor('#0F172A')
      .text(String(val), left + 120, y, { width: infoWidth - 120 });
    y += 19;
  }

  // Right Box 1: Sharp Portrait Photo (75x90 pt = exact 1:1.2 ratio)
  const photoX = left + pageWidth - 172;
  const photoY = infoTop;
  const photoW = 75;
  const photoH = 90;
  doc.rect(photoX, photoY, photoW, photoH).fill('#F8FAFC');
  if (admit.photoBuffer && Buffer.isBuffer(admit.photoBuffer)) {
    doc.image(admit.photoBuffer, photoX, photoY, {
      fit: [photoW, photoH],
      align: 'center',
      valign: 'center',
    });
  } else if (admit.photoPath && fs.existsSync(admit.photoPath)) {
    doc.image(admit.photoPath, photoX, photoY, {
      fit: [photoW, photoH],
      align: 'center',
      valign: 'center',
    });
  } else {
    doc
      .font('Helvetica-Bold')
      .fontSize(18)
      .fillColor('#94A3B8')
      .text(initialsOf(admit.studentName), photoX, photoY + 34, {
        width: photoW,
        align: 'center',
      });
  }
  doc.rect(photoX, photoY, photoW, photoH).lineWidth(0.9).stroke('#94A3B8');
  doc
    .font('Helvetica')
    .fontSize(7.5)
    .fillColor('#64748B')
    .text('Candidate Photo', photoX, photoY + photoH + 3, {
      width: photoW,
      align: 'center',
    });

  // Right Box 2: Dynamic Verification QR Code
  const qrX = left + pageWidth - 88;
  const qrY = infoTop;
  const qrSize = 84;
  const qrBuf = await generateQrPngBuffer(admit.verifyUrl);
  doc
    .roundedRect(qrX - 3, qrY - 3, qrSize + 6, qrSize + 6, 4)
    .lineWidth(0.8)
    .stroke('#CBD5E1');
  doc.image(qrBuf, qrX, qrY, { width: qrSize, height: qrSize });
  doc
    .font('Helvetica-Bold')
    .fontSize(7.5)
    .fillColor('#4338CA')
    .text('SCAN TO VERIFY', qrX - 3, qrY + qrSize + 6, {
      width: qrSize + 6,
      align: 'center',
    });

  // Subject Examination Schedule Table
  const tableTop = Math.max(y + 18, infoTop + 125);
  doc
    .font('Helvetica-Bold')
    .fontSize(11)
    .fillColor('#0F172A')
    .text('Approved Examination Schedule', left + 4, tableTop);

  const cols = [
    { header: 'Subject', width: pageWidth * 0.34 },
    { header: 'Date', width: pageWidth * 0.17 },
    { header: 'Time Slot', width: pageWidth * 0.21 },
    { header: 'Room & Seat', width: pageWidth * 0.14 },
    { header: 'Invigilator Sign', width: pageWidth * 0.14 },
  ];

  let tableY = tableTop + 18;
  doc.rect(left, tableY, pageWidth, 24).fill('#1E293B');
  let xCursor = left;
  doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#FFFFFF');
  for (const col of cols) {
    doc.text(col.header, xCursor + 6, tableY + 7, {
      width: col.width - 12,
      lineBreak: false,
      ellipsis: true,
    });
    xCursor += col.width;
  }
  tableY += 24;

  const scheduleRows =
    admit.subjects.length > 0
      ? admit.subjects
      : [
          {
            subject: admit.examName,
            date: admit.examDateLabel,
            timeSlot: admit.timeSlot,
            roomNumber: `${admit.roomNumber} (${admit.seatNumber})`,
          },
        ];

  scheduleRows.forEach((row, idx) => {
    const rowH = 24;
    if (idx % 2 === 1) {
      doc.rect(left, tableY, pageWidth, rowH).fill('#F8FAFC');
    }
    doc
      .rect(left, tableY, pageWidth, rowH)
      .lineWidth(0.5)
      .stroke('#CBD5E1');

    const values = [
      row.subject,
      row.date,
      row.timeSlot,
      row.roomNumber || `${admit.roomNumber} (${admit.seatNumber})`,
      '____________',
    ];

    xCursor = left;
    doc.font('Helvetica').fontSize(8.5).fillColor('#0F172A');
    values.forEach((val, colIdx) => {
      doc.text(String(val), xCursor + 6, tableY + 7, {
        width: cols[colIdx].width - 12,
        ellipsis: true,
        lineBreak: false,
      });
      xCursor += cols[colIdx].width;
    });
    tableY += rowH;
  });

  // Hall Instructions
  const instrTop = tableY + 24;
  doc
    .font('Helvetica-Bold')
    .fontSize(9.5)
    .fillColor('#0F172A')
    .text('Examination Hall Instructions:', left + 4, instrTop);
  doc
    .font('Helvetica')
    .fontSize(8.5)
    .fillColor('#475569')
    .text(
      '1. Candidates must report to their allotted examination hall 20 minutes before the scheduled start time.\n' +
        '2. Carrying this Admit Card along with the School Identity Card is mandatory for entry.\n' +
        '3. Electronic gadgets, calculators, or smartwatches are strictly prohibited unless permitted.\n' +
        '4. Invigilators verify candidate identity live using the QR security seal printed above.',
      left + 4,
      instrTop + 14,
      { width: pageWidth - 8, lineGap: 3 },
    );

  // School Seal & Principal Signature Box near bottom
  const sigTop = Math.max(instrTop + 95, doc.page.height - 135);
  doc
    .roundedRect(left + 10, sigTop, 130, 56, 6)
    .lineWidth(0.8)
    .dash(3, { space: 2 })
    .stroke('#94A3B8')
    .undash();
  doc
    .font('Helvetica-Bold')
    .fontSize(8.5)
    .fillColor('#64748B')
    .text('SCHOOL OFFICIAL SEAL', left + 10, sigTop + 23, {
      width: 130,
      align: 'center',
    });

  doc
    .moveTo(left + pageWidth - 170, sigTop + 36)
    .lineTo(left + pageWidth - 10, sigTop + 36)
    .lineWidth(0.8)
    .stroke('#334155');
  doc
    .font('Helvetica-Bold')
    .fontSize(9)
    .fillColor('#0F172A')
    .text('Principal / Controller of Exams', left + pageWidth - 170, sigTop + 42, {
      width: 160,
      align: 'center',
    });
}

async function collectPdfToStream(
  targetStream: Writable,
  buildFn: (doc: any) => Promise<void>,
): Promise<void> {
  await new Promise<void>(async (resolve, reject) => {
    const doc = new PDFDocument({ autoFirstPage: false });
    targetStream.on('finish', resolve);
    targetStream.on('error', reject);
    doc.on('error', reject);
    doc.pipe(targetStream);

    try {
      await buildFn(doc);
      doc.end();
    } catch (err) {
      doc.end();
      reject(err);
    }
  });
}

export async function renderCr80IdCardsPdfBuffer(
  cards: Cr80IdCardData[],
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const writable = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
  });
  await collectPdfToStream(writable, async (doc) => {
    for (const card of cards) {
      await drawCr80IdCardPage(doc, card);
    }
  });
  return Buffer.concat(chunks);
}

export async function renderCr80IdCardsPdfToFile(
  cards: Cr80IdCardData[],
  filePath: string,
  onProgress?: (index: number, total: number) => Promise<void>,
): Promise<void> {
  const stream = fs.createWriteStream(filePath);
  await collectPdfToStream(stream, async (doc) => {
    for (let i = 0; i < cards.length; i += 1) {
      await drawCr80IdCardPage(doc, cards[i]);
      if (onProgress) await onProgress(i + 1, cards.length);
    }
  });
}

export async function renderAdmitCardsPdfBuffer(
  admits: AdmitCardPdfData[],
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const writable = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
  });
  await collectPdfToStream(writable, async (doc) => {
    for (const admit of admits) {
      await drawAdmitCardPage(doc, admit);
    }
  });
  return Buffer.concat(chunks);
}

export async function renderAdmitCardsPdfToFile(
  admits: AdmitCardPdfData[],
  filePath: string,
  onProgress?: (index: number, total: number) => Promise<void>,
): Promise<void> {
  const stream = fs.createWriteStream(filePath);
  await collectPdfToStream(stream, async (doc) => {
    for (let i = 0; i < admits.length; i += 1) {
      await drawAdmitCardPage(doc, admits[i]);
      if (onProgress) await onProgress(i + 1, admits.length);
    }
  });
}
