import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { Errors } from '../utils/errors.js';
import { sha256 } from '../utils/crypto.js';
import { env } from '../config/env.js';

/**
 * Validates an uploaded PDF buffer:
 * - Non-empty and within max size
 * - Starts with %PDF- magic bytes
 * - Parseable by pdf-lib without encryption/password
 * - Has at least 1 page
 */
export async function validatePdfBuffer(buffer, maxMb = env.maxPdfSizeMb) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw Errors.invalidPdf('Uploaded file is empty.');
  }

  const maxBytes = maxMb * 1024 * 1024;
  if (buffer.length > maxBytes) {
    throw Errors.pdfTooLarge(maxMb);
  }

  // Verify %PDF- magic signature
  const header = buffer.subarray(0, 5).toString('ascii');
  if (header !== '%PDF-') {
    throw Errors.invalidPdf('File does not have a valid PDF signature.');
  }

  let pdfDoc;
  try {
    pdfDoc = await PDFDocument.load(buffer, { ignoreEncryption: false });
  } catch (err) {
    const msg = String(err?.message || '').toLowerCase();
    if (msg.includes('encrypt') || msg.includes('password')) {
      throw Errors.passwordProtectedPdf();
    }
    throw Errors.invalidPdf('PDF is corrupted or malformed.');
  }

  const pageCount = pdfDoc.getPageCount();
  if (!Number.isInteger(pageCount) || pageCount < 1) {
    throw Errors.invalidPdf('PDF contains zero pages.');
  }

  return {
    pageCount,
    fileSizeBytes: buffer.length,
    sha256Hash: sha256(buffer)
  };
}

/**
 * Parses and validates a page range string (e.g. "all", "1-3, 5, 7-9")
 * against totalPages. Returns sorted unique page numbers and count.
 */
export function parseAndValidatePageRange(pageRange, totalPages) {
  if (!pageRange || String(pageRange).trim().toLowerCase() === 'all') {
    const pages = Array.from({ length: totalPages }, (_, i) => i + 1);
    return { normalized: 'all', pages, count: totalPages };
  }

  const raw = String(pageRange).trim();
  if (!/^[0-9,\s-]+$/.test(raw)) {
    throw Errors.unsupportedPageRange('Page range may only contain numbers, commas, and hyphens.');
  }

  const selected = new Set();
  const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw Errors.unsupportedPageRange('Page range cannot be empty.');
  }

  for (const part of parts) {
    if (part.includes('-')) {
      const bounds = part.split('-').map((n) => n.trim());
      if (bounds.length !== 2 || !bounds[0] || !bounds[1]) {
        throw Errors.unsupportedPageRange(`Invalid range segment: "${part}".`);
      }
      const start = Number(bounds[0]);
      const end = Number(bounds[1]);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > totalPages || start > end) {
        throw Errors.unsupportedPageRange(`Page range "${part}" is outside 1-${totalPages}.`);
      }
      for (let p = start; p <= end; p++) {
        selected.add(p);
      }
    } else {
      const page = Number(part);
      if (!Number.isInteger(page) || page < 1 || page > totalPages) {
        throw Errors.unsupportedPageRange(`Page ${part} is outside 1-${totalPages}.`);
      }
      selected.add(page);
    }
  }

  const pages = Array.from(selected).sort((a, b) => a - b);
  if (pages.length === 0) {
    throw Errors.unsupportedPageRange('At least one page must be selected.');
  }

  return {
    normalized: raw.replace(/\s+/g, ''),
    pages,
    count: pages.length
  };
}

/**
 * Generates a 1-page A4 self-test & alignment PDF for remote printer diagnostics.
 */
export async function createCalibrationTestPdfBuffer({ stationCode, printerName }) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595.28, 841.89]);
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const fontReg = await doc.embedFont(StandardFonts.Helvetica);

  page.drawRectangle({ x: 40, y: 740, width: 515, height: 60, color: rgb(0.95, 0.42, 0.06) });
  page.drawText('printora. — Printer Self-Test Page', { x: 56, y: 764, size: 20, font: fontBold, color: rgb(1, 1, 1) });

  page.drawText(`Station: ${stationCode}`, { x: 44, y: 700, size: 14, font: fontBold, color: rgb(0.08, 0.08, 0.08) });
  page.drawText(`Printer: ${printerName}`, { x: 44, y: 678, size: 12, font: fontReg, color: rgb(0.25, 0.25, 0.25) });
  page.drawText(`Generated: ${new Date().toISOString()}`, { x: 44, y: 658, size: 11, font: fontReg, color: rgb(0.35, 0.35, 0.35) });

  // CMYK + Grayscale alignment bars
  const swatches = [
    rgb(0, 0.68, 0.94),
    rgb(0.93, 0, 0.55),
    rgb(1, 0.95, 0),
    rgb(0.08, 0.08, 0.08),
    rgb(0.55, 0.55, 0.55),
    rgb(0.85, 0.85, 0.85)
  ];
  swatches.forEach((c, idx) => {
    page.drawRectangle({ x: 44 + idx * 82, y: 580, width: 72, height: 34, color: c });
  });

  page.drawRectangle({
    x: 40,
    y: 40,
    width: 515,
    height: 760,
    borderColor: rgb(0.85, 0.85, 0.85),
    borderWidth: 1
  });

  return Buffer.from(await doc.save());
}
