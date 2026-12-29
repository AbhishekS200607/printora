import { PDFDocument } from 'pdf-lib';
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
