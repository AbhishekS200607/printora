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
