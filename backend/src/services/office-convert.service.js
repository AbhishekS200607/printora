import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Errors } from '../utils/errors.js';

const execFileAsync = promisify(execFile);

let libreOfficeAvailablePromise = null;

export async function isLibreOfficeAvailable() {
  if (!libreOfficeAvailablePromise) {
    libreOfficeAvailablePromise = execFileAsync('soffice', ['--version'], { timeout: 5000 })
      .then(() => true)
      .catch(() => false);
  }
  return libreOfficeAvailablePromise;
}

export function isOfficeFile(filename = '', buffer) {
  const lower = String(filename || '').toLowerCase();
  const hasOfficeExt = lower.endsWith('.docx') || lower.endsWith('.pptx');
  if (!hasOfficeExt) return false;
  if (!buffer || buffer.length < 4) return false;
  // ZIP magic bytes: PK\x03\x04
  return buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
}

export async function convertOfficeToPdf(buffer, originalFilename = 'document.docx') {
  const available = await isLibreOfficeAvailable();
  if (!available) {
    throw Errors.unsupportedMediaType('DOCX/PPTX conversion is not enabled on this server. Please upload a PDF or image.');
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'printora-office-'));
  const ext = String(originalFilename).toLowerCase().endsWith('.pptx') ? '.pptx' : '.docx';
  const inputPath = path.join(tmpDir, `input${ext}`);
  const expectedPdfPath = path.join(tmpDir, 'input.pdf');

  try {
    await fs.writeFile(inputPath, buffer);
    await execFileAsync('soffice', ['--headless', '--convert-to', 'pdf', '--outdir', tmpDir, inputPath], {
      timeout: 25000
    });
    const pdfBuffer = await fs.readFile(expectedPdfPath);
    const pdfName = String(originalFilename).replace(/\.(docx|pptx)$/i, '.pdf');
    return { pdfBuffer, pdfName };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
