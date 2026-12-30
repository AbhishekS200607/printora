import { CONFIG } from './config.js';

let pdfjsLib = null;

async function loadPdfJs() {
  if (pdfjsLib) return pdfjsLib;
  pdfjsLib = await import(CONFIG.PDFJS_URL);
  pdfjsLib.GlobalWorkerOptions.workerSrc = CONFIG.PDFJS_WORKER_URL;
  return pdfjsLib;
}

export async function openPdfFromArrayBuffer(arrayBuffer, password = undefined) {
  const lib = await loadPdfJs();
  const loadingTask = lib.getDocument({ data: new Uint8Array(arrayBuffer), password });
  return loadingTask.promise;
}

/**
 * Checks if a PDF is password-protected; if so, unlocks it via pdf.js with user password,
 * renders each page to ~150-200 DPI canvas, and assembles an unlocked pdf-lib PDF.
 */
export async function unlockEncryptedPdfIfNeeded(file, promptPasswordFn, maxPdfSizeMb = 20, onProgress = null) {
  const lib = await loadPdfJs();
  const buf = await file.arrayBuffer();
  let pdfDoc = null;
  let usedPassword = false;

  try {
    pdfDoc = await lib.getDocument({ data: new Uint8Array(buf) }).promise;
    return { file, unlocked: false };
  } catch (err) {
    if (err?.name !== 'PasswordException') {
      throw err;
    }
    usedPassword = true;
    let isRetry = false;
    while (!pdfDoc) {
      const password = await promptPasswordFn(isRetry, file.name);
      if (password === null) {
        throw new Error('Password entry cancelled.');
      }
      try {
        pdfDoc = await lib.getDocument({ data: new Uint8Array(buf), password }).promise;
      } catch (pwErr) {
        if (pwErr?.name === 'PasswordException') {
          isRetry = true;
          continue;
        }
        throw pwErr;
      }
    }
  }

  if (!usedPassword || !pdfDoc) return { file, unlocked: false };

  const { PDFDocument } = await import(CONFIG.PDF_LIB_URL);
  const outDoc = await PDFDocument.create();
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');

  for (let p = 1; p <= pdfDoc.numPages; p++) {
    onProgress?.(p, pdfDoc.numPages);
    const page = await pdfDoc.getPage(p);
    const vp1 = page.getViewport({ scale: 1 });
    // ~150-200 DPI (2.1x of 72 DPI = ~151 DPI, capped at max 2200px edge)
    const maxEdge = Math.max(vp1.width, vp1.height) || 842;
    const scale = Math.min(2.2, 1800 / maxEdge);
    const vp = page.getViewport({ scale });
    canvas.width = Math.max(1, Math.round(vp.width));
    canvas.height = Math.max(1, Math.round(vp.height));
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;

    const jpgDataUrl = canvas.toDataURL('image/jpeg', 0.88);
    const jpgBytes = Uint8Array.from(atob(jpgDataUrl.split(',')[1]), (c) => c.charCodeAt(0));
    const jpgImg = await outDoc.embedJpg(jpgBytes);
    const outPage = outDoc.addPage([vp1.width, vp1.height]);
    outPage.drawImage(jpgImg, { x: 0, y: 0, width: vp1.width, height: vp1.height });
  }

  const outBytes = await outDoc.save();
  if (outBytes.byteLength > maxPdfSizeMb * 1024 * 1024) {
    throw new Error(`Unlocked PDF exceeds the ${maxPdfSizeMb} MB upload limit.`);
  }
  const baseName = (file.name || 'document.pdf').replace(/\.pdf$/i, '');
  const unlockedFile = new File([outBytes], `${baseName}.pdf`, { type: 'application/pdf' });
  return { file: unlockedFile, unlocked: true };
}

export async function renderPdfPageToCanvas(pdfDoc, pageNumber, canvas, scale = 1.15) {
  const page = await pdfDoc.getPage(pageNumber);
  const viewport = page.getViewport({ scale });
  const ctx = canvas.getContext('2d');
  canvas.height = viewport.height;
  canvas.width = viewport.width;
  await page.render({ canvasContext: ctx, viewport }).promise;
}

/**
 * Classifies each page of a PDF as 'color' or 'bw' using a fast 64x64 offscreen canvas sample.
 */
export async function detectPdfPageColors(pdfDoc) {
  const numPages = pdfDoc?.numPages || 0;
  const pageColors = [];
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  let colorPages = 0;
  let bwPages = 0;
  const blankPages = [];

  for (let p = 1; p <= numPages; p++) {
    const page = await pdfDoc.getPage(p);
    const vp0 = page.getViewport({ scale: 1 });
    const scale = Math.min(64 / vp0.width, 64 / vp0.height);
    const vp = page.getViewport({ scale });
    canvas.width = Math.max(1, Math.round(vp.width));
    canvas.height = Math.max(1, Math.round(vp.height));
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;

    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const totalPixels = canvas.width * canvas.height;
    let colorPixels = 0;
    let nonWhitePixels = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      if (r < 245 || g < 245 || b < 245) nonWhitePixels++;
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      if (maxC > 25 && (maxC - minC) > 22) {
        colorPixels++;
      }
    }
    if ((nonWhitePixels / Math.max(1, totalPixels)) < 0.004) {
      blankPages.push(p);
    }
    const isColor = (colorPixels / Math.max(1, totalPixels)) > 0.005;
    if (isColor) {
      pageColors.push('color');
      colorPages++;
    } else {
      pageColors.push('bw');
      bwPages++;
    }
  }

  return { pageColors, blankPages, colorPages, bwPages };
}
