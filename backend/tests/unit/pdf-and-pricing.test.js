import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { validatePdfBuffer, parseAndValidatePageRange } from '../../src/services/pdf.service.js';
import { validateCapabilities, calculatePrintPrice, calculateSheetsNeeded } from '../../src/services/pricing.service.js';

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

test('N-up pricing and Smart Color Split validation/billing work deterministically', () => {
  const rules = [
    { paper_size: 'A4', color_mode: 'bw', duplex: false, price_per_page_paise: 200, is_active: true },
    { paper_size: 'A4', color_mode: 'color', duplex: false, price_per_page_paise: 800, is_active: true }
  ];

  // 5 pages at 2-up => ceil(5/2) = 3 sheets * 200p = 600p
  const nup2 = calculatePrintPrice(rules, {
    paperSize: 'A4',
    colorMode: 'bw',
    duplex: false,
    selectedPagesCount: 5,
    copies: 1,
    pagesPerSheet: 2
  });
  assert.equal(nup2.sheetsPerCopy, 3);
  assert.equal(nup2.totalAmountPaise, 600);

  // 9 pages at 4-up => ceil(9/4) = 3 sheets * 2 copies * 200p = 1200p
  const nup4 = calculatePrintPrice(rules, {
    paperSize: 'A4',
    colorMode: 'bw',
    duplex: false,
    selectedPagesCount: 9,
    copies: 2,
    pagesPerSheet: 4
  });
  assert.equal(nup4.sheetsPerCopy, 3);
  assert.equal(nup4.totalPagesPrinted, 6);
  assert.equal(nup4.totalAmountPaise, 1200);

  // Smart Color Split: 3 color + 7 B&W = 10 pages -> 3*800 + 7*200 = 3800p
  const autoPrice = calculatePrintPrice(rules, {
    paperSize: 'A4',
    colorMode: 'auto',
    duplex: false,
    selectedPagesCount: 10,
    copies: 1,
    colorPagesCount: 3,
    bwPagesCount: 7
  });
  assert.equal(autoPrice.totalAmountPaise, 3800);

  // Mismatched color + bw counts must fail
  assert.throws(
    () => calculatePrintPrice(rules, {
      paperSize: 'A4',
      colorMode: 'auto',
      duplex: false,
      selectedPagesCount: 10,
      copies: 1,
      colorPagesCount: 3,
      bwPagesCount: 6
    }),
    (err) => err.code === 'UNSUPPORTED_OPTION'
  );

  // Bulk discount: 50 pages at 200p = 10000p gross -> 10% off (1000p) = 9000p
  const bulk = calculatePrintPrice(rules, {
    paperSize: 'A4',
    colorMode: 'bw',
    duplex: false,
    selectedPagesCount: 50,
    copies: 1
  });
  assert.equal(bulk.bulkDiscountPaise, 1000);
  assert.equal(bulk.totalAmountPaise, 9000);
});

test('calculateSheetsNeeded computes physical sheets accurately across N-up, duplex, and copies', () => {
  assert.equal(calculateSheetsNeeded({ selectedPagesCount: 5, pagesPerSheet: 1, duplex: false, copies: 1 }), 5);
  assert.equal(calculateSheetsNeeded({ selectedPagesCount: 5, pagesPerSheet: 1, duplex: true, copies: 1 }), 3);
  assert.equal(calculateSheetsNeeded({ selectedPagesCount: 5, pagesPerSheet: 2, duplex: false, copies: 2 }), 6);
  assert.equal(calculateSheetsNeeded({ selectedPagesCount: 9, pagesPerSheet: 4, duplex: true, copies: 2 }), 4);
});
