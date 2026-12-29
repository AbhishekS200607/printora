const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.bmp'];
const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/bmp']);

export function isSupportedImageFile(file) {
  if (!file) return false;
  if (IMAGE_MIME_TYPES.has(file.type)) return true;
  const lower = (file.name || '').toLowerCase();
  return IMAGE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

async function loadBitmap(file) {
  if (typeof createImageBitmap === 'function') {
    return createImageBitmap(file);
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };
    img.src = url;
  });
}

/**
 * Converts a PNG/JPG/WebP/BMP image File into a single-page A4 PDF File
 * so it flows natively through PDF.js preview, server validation, and CUPS.
 */
export async function convertImageFileToPdf(file) {
  const bitmap = await loadBitmap(file);
  const srcW = bitmap.width;
  const srcH = bitmap.height;
  if (!srcW || !srcH) {
    throw new Error('Could not read image dimensions.');
  }

  // Cap longest edge at 2480px (~300 DPI on A4) to keep upload fast and crisp
  const maxDim = 2480;
  const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
  const pxW = Math.max(1, Math.round(srcW * scale));
  const pxH = Math.max(1, Math.round(srcH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = pxW;
  canvas.height = pxH;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, pxW, pxH);
  ctx.drawImage(bitmap, 0, 0, pxW, pxH);
  if (typeof bitmap.close === 'function') bitmap.close();

  const jpegBlob = await new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Image encoding failed.'))), 'image/jpeg', 0.92);
  });
  const jpegBytes = new Uint8Array(await jpegBlob.arrayBuffer());

  // Fit centered inside A4 (auto landscape if image is wider than tall)
  const isLandscape = pxW > pxH;
  const pageW = isLandscape ? 841.89 : 595.28;
  const pageH = isLandscape ? 595.28 : 841.89;
  const margin = 36;
  const maxW = pageW - margin * 2;
  const maxH = pageH - margin * 2;
  const fit = Math.min(maxW / pxW, maxH / pxH);
  const drawW = (pxW * fit).toFixed(2);
  const drawH = (pxH * fit).toFixed(2);
  const drawX = ((pageW - pxW * fit) / 2).toFixed(2);
  const drawY = ((pageH - pxH * fit) / 2).toFixed(2);

  const enc = new TextEncoder();
  const chunks = [];
  let offset = 0;
  const offsets = [0];

  const pushStr = (s) => {
    const b = enc.encode(s);
    chunks.push(b);
    offset += b.length;
  };
  const pushBytes = (b) => {
    chunks.push(b);
    offset += b.length;
  };

  pushStr('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');

  offsets.push(offset);
  pushStr('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  offsets.push(offset);
  pushStr('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');

  offsets.push(offset);
  pushStr(`3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n`);

  offsets.push(offset);
  pushStr(`4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${pxW} /Height ${pxH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`);
  pushBytes(jpegBytes);
  pushStr('\nendstream\nendobj\n');

  const contentStream = `q\n${drawW} 0 0 ${drawH} ${drawX} ${drawY} cm\n/Im0 Do\nQ\n`;
  offsets.push(offset);
  pushStr(`5 0 obj\n<< /Length ${contentStream.length} >>\nstream\n${contentStream}endstream\nendobj\n`);

  const xrefStart = offset;
  pushStr(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (let i = 1; i < offsets.length; i++) {
    pushStr(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  pushStr(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`);

  const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }

  const baseName = (file.name || 'image').replace(/\.[^.]+$/, '');
  return new File([out], `${baseName}.pdf`, { type: 'application/pdf' });
}

export async function getPdfPageCount(pdfFile) {
  const { PDFDocument } = await import('/js/vendor/pdf-lib.esm.min.js');
  const buf = await pdfFile.arrayBuffer();
  const doc = await PDFDocument.load(buf, { ignoreEncryption: false });
  return doc.getPageCount();
}

export async function mergePdfFiles(pdfFiles, outputName = 'merged-document.pdf') {
  if (pdfFiles.length === 1) return pdfFiles[0];
  const { PDFDocument } = await import('/js/vendor/pdf-lib.esm.min.js');
  const merged = await PDFDocument.create();
  for (const file of pdfFiles) {
    const buf = await file.arrayBuffer();
    const src = await PDFDocument.load(buf, { ignoreEncryption: false });
    const pages = await merged.copyPages(src, src.getPageIndices());
    for (const p of pages) merged.addPage(p);
  }
  const bytes = await merged.save();
  return new File([bytes], outputName, { type: 'application/pdf' });
}
