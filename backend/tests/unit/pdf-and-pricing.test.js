import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { validatePdfBuffer, parseAndValidatePageRange } from '../../src/services/pdf.service.js';
import { validateCapabilities, calculatePrintPrice } from '../../src/services/pricing.service.js';

async function makeSamplePdf(pageCount = 3) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) doc.addPage([595, 842]);
  return Buffer.from(await doc.save());
}

test('validatePdfBuffer accepts valid PDF and counts pages', async () => {
  const buf = await makeSamplePdf(4);
  const res = await validatePdfBuffer(buf, 20);
  assert.equal(res.pageCount, 4);
  assert.ok(res.sha256Hash.length === 64);
});

test('validatePdfBuffer rejects non-PDF signature and oversized PDF', async () => {
  await assert.rejects(() => validatePdfBuffer(Buffer.from('NOT_A_PDF'), 20), (err) => err.code === 'INVALID_PDF');
  const buf = await makeSamplePdf(1);
  await assert.rejects(() => validatePdfBuffer(buf, 0.0001), (err) => err.code === 'PDF_TOO_LARGE');
});

test('parseAndValidatePageRange parses ranges and rejects out-of-bounds', () => {
  assert.deepEqual(parseAndValidatePageRange('all', 5).pages, [1, 2, 3, 4, 5]);
  assert.deepEqual(parseAndValidatePageRange('1-2, 4', 5).pages, [1, 2, 4]);
  assert.throws(() => parseAndValidatePageRange('1-7', 5), (err) => err.code === 'INVALID_PAGE_RANGE');
});

test('validateCapabilities and calculatePrintPrice enforce printer limits and paise accuracy', () => {
  const caps = {
    supports_color: false,
    supports_bw: true,
    supports_duplex: true,
    supported_paper_sizes: ['A4'],
    max_copies: 10,
    max_pages_per_job: 50
  };

  assert.throws(
    () => validateCapabilities(caps, { colorMode: 'color', duplex: false, paperSize: 'A4', copies: 1, selectedPagesCount: 2 }),
    (err) => err.code === 'UNSUPPORTED_OPTION'
  );

  const rules = [
    { paper_size: 'A4', color_mode: 'bw', duplex: true, price_per_page_paise: 150, is_active: true }
  ];
  const price = calculatePrintPrice(rules, { paperSize: 'A4', colorMode: 'bw', duplex: true, selectedPagesCount: 4, copies: 2 });
  assert.equal(price.unitPricePaise, 150);
  assert.equal(price.totalAmountPaise, 1200);
});
