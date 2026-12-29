import { CONFIG } from './config.js';

let pdfjsLib = null;

async function loadPdfJs() {
  if (pdfjsLib) return pdfjsLib;
  pdfjsLib = await import(CONFIG.PDFJS_URL);
  pdfjsLib.GlobalWorkerOptions.workerSrc = CONFIG.PDFJS_WORKER_URL;
  return pdfjsLib;
}

export async function openPdfFromArrayBuffer(arrayBuffer) {
  const lib = await loadPdfJs();
  const loadingTask = lib.getDocument({ data: new Uint8Array(arrayBuffer) });
  return loadingTask.promise;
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
