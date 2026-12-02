import { BadRequestException } from '@nestjs/common';
import {
  MAX_UPLOAD_FILE_SIZE_BYTES,
  createUploadMulterOptions,
  validateUploadedFile,
} from './file-validation';

const VALID_JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const VALID_PNG_HEADER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00,
]);
const VALID_PDF_BUFFER = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF');

describe('file-validation', () => {
  it('accepts valid JPEG, PNG, and PDF files within 5MB', async () => {
    await expect(
      validateUploadedFile({
        originalname: 'photo.jpg',
        mimetype: 'image/jpeg',
        size: VALID_JPEG_HEADER.length,
        buffer: VALID_JPEG_HEADER,
      }),
    ).resolves.toEqual({ normalizedMimeType: 'image/jpeg' });

    await expect(
      validateUploadedFile({
        originalname: 'id-card.png',
        mimetype: 'image/png',
        size: VALID_PNG_HEADER.length,
        buffer: VALID_PNG_HEADER,
      }),
    ).resolves.toEqual({ normalizedMimeType: 'image/png' });

    await expect(
      validateUploadedFile({
        originalname: 'tc.pdf',
        mimetype: 'application/pdf',
        size: VALID_PDF_BUFFER.length,
        buffer: VALID_PDF_BUFFER,
      }),
    ).resolves.toEqual({ normalizedMimeType: 'application/pdf' });
  });

  it('rejects files larger than 5MB', async () => {
    await expect(
      validateUploadedFile({
        originalname: 'large.pdf',
        mimetype: 'application/pdf',
        size: MAX_UPLOAD_FILE_SIZE_BYTES + 1,
        buffer: VALID_PDF_BUFFER,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects disallowed file types such as SVG or EXE', async () => {
    await expect(
      validateUploadedFile({
        originalname: 'vector.svg',
        mimetype: 'image/svg+xml',
        size: 16,
        buffer: Buffer.from('<svg></svg>'),
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      validateUploadedFile({
        originalname: 'payload.exe',
        mimetype: 'application/x-msdownload',
        size: 4,
        buffer: Buffer.from('MZ\x90\x00'),
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects extension-MIME mismatch and spoofed magic bytes', async () => {
    await expect(
      validateUploadedFile({
        originalname: 'fake.png',
        mimetype: 'application/pdf',
        size: VALID_PDF_BUFFER.length,
        buffer: VALID_PDF_BUFFER,
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      validateUploadedFile({
        originalname: 'spoof.jpg',
        mimetype: 'image/jpeg',
        size: 10,
        buffer: Buffer.from('MZnotajpeg'),
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('blocks EICAR test virus signature and dangerous PDF JavaScript actions', async () => {
    const eicarToken = [
      'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR',
      'STANDARD-ANTIVIRUS-TEST-FILE!$H+H*',
    ].join('-');
    const infectedPdf = Buffer.from(`%PDF-1.4\n% ${eicarToken}\n%%EOF`);

    await expect(
      validateUploadedFile({
        originalname: 'infected.pdf',
        mimetype: 'application/pdf',
        size: infectedPdf.length,
        buffer: infectedPdf,
      }),
    ).rejects.toThrow(BadRequestException);

    const jsPdf = Buffer.from(
      '%PDF-1.7\n1 0 obj\n<< /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>\nendobj',
    );

    await expect(
      validateUploadedFile({
        originalname: 'active-js.pdf',
        mimetype: 'application/pdf',
        size: jsPdf.length,
        buffer: jsPdf,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('configures multer with 5MB limit and JPEG/PNG/PDF filter', () => {
    const options = createUploadMulterOptions();
    expect(options.limits.fileSize).toBe(5 * 1024 * 1024);

    const svgCallback = jest.fn();
    options.fileFilter(
      {},
      { originalname: 'logo.svg', mimetype: 'image/svg+xml' },
      svgCallback,
    );
    expect(svgCallback).toHaveBeenCalledWith(expect.any(BadRequestException), false);

    const pdfCallback = jest.fn();
    options.fileFilter(
      {},
      { originalname: 'marksheet.pdf', mimetype: 'application/pdf' },
      pdfCallback,
    );
    expect(pdfCallback).toHaveBeenCalledWith(null, true);
  });
});
