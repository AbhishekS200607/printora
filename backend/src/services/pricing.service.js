import { Errors } from '../utils/errors.js';

/**
 * Validates print options against the target printer's reported capabilities.
 */
export function validateCapabilities(capabilities, options) {
  const {
    colorMode,
    duplex,
    paperSize,
    copies,
    selectedPagesCount,
    pagesPerSheet = 1,
    orientation = 'portrait',
    rotationDeg = 0,
    cornerStamp = '',
    colorPagesCount = null,
    bwPagesCount = null
  } = options;

  if (!['bw', 'color', 'auto'].includes(colorMode)) {
    throw Errors.unsupportedOption(`Unsupported color mode "${colorMode}".`);
  }
  if (colorMode === 'color' && !capabilities.supports_color) {
    throw Errors.unsupportedOption('Selected printer does not support color printing.');
  }
  if (colorMode === 'bw' && !capabilities.supports_bw) {
    throw Errors.unsupportedOption('Selected printer does not support black-and-white printing.');
  }
  if (colorMode === 'auto') {
    if (!Number.isInteger(colorPagesCount) || !Number.isInteger(bwPagesCount) || colorPagesCount < 0 || bwPagesCount < 0) {
      throw Errors.unsupportedOption('Smart Color Split requires non-negative integer page counts.');
    }
    if (colorPagesCount + bwPagesCount !== selectedPagesCount) {
      throw Errors.unsupportedOption('Color and B&W page counts must sum to the selected page count.');
    }
    if (colorPagesCount > 0 && !capabilities.supports_color) {
      throw Errors.unsupportedOption('Selected printer does not support color printing.');
    }
    if (bwPagesCount > 0 && !capabilities.supports_bw) {
      throw Errors.unsupportedOption('Selected printer does not support black-and-white printing.');
    }
  }

  if (![1, 2, 4].includes(Number(pagesPerSheet))) {
    throw Errors.unsupportedOption('Pages per sheet must be 1, 2, or 4.');
  }
  if (!['portrait', 'landscape'].includes(orientation)) {
    throw Errors.unsupportedOption('Orientation must be portrait or landscape.');
  }
  if (![0, 90, 180, 270].includes(Number(rotationDeg))) {
    throw Errors.unsupportedOption('Rotation must be 0, 90, 180, or 270 degrees.');
  }
  if (cornerStamp && String(cornerStamp).length > 40) {
    throw Errors.unsupportedOption('Corner stamp must be 40 characters or fewer.');
  }
  if (duplex && !capabilities.supports_duplex) {
    throw Errors.unsupportedOption('Selected printer does not support double-sided (duplex) printing.');
  }
  if (!capabilities.supported_paper_sizes.includes(paperSize)) {
    throw Errors.unsupportedOption(`Paper size "${paperSize}" is not supported by this printer.`);
  }
  if (!Number.isInteger(copies) || copies < 1 || copies > capabilities.max_copies) {
    throw Errors.unsupportedOption(`Copies must be between 1 and ${capabilities.max_copies}.`);
  }
  if (selectedPagesCount > capabilities.max_pages_per_job) {
    throw Errors.unsupportedOption(`Selected pages (${selectedPagesCount}) exceed printer limit (${capabilities.max_pages_per_job}).`);
  }
}

export function calculateSheetsNeeded({
  selectedPagesCount,
  pagesPerSheet = 1,
  duplex = false,
  copies = 1
}) {
  const pages = Math.max(0, Number(selectedPagesCount || 0));
  const nUp = [1, 2, 4].includes(Number(pagesPerSheet)) ? Number(pagesPerSheet) : 1;
  const layoutPages = Math.ceil(pages / nUp);
  const sheetsPerCopy = duplex ? Math.ceil(layoutPages / 2) : layoutPages;
  return sheetsPerCopy * Math.max(1, Number(copies || 1));
}

/**
 * Calculates deterministic integer paise pricing on the backend.
 * Supports N-up sheet billing (pagesPerSheet: 1 | 2 | 4) and Smart Color Split (colorMode: 'auto').
 * Never trusts client-submitted prices.
 */
export function calculatePrintPrice(pricingRules, {
  paperSize,
  colorMode,
  duplex,
  selectedPagesCount,
  copies,
  pagesPerSheet = 1,
  colorPagesCount = null,
  bwPagesCount = null
}) {
  const nUp = [1, 2, 4].includes(Number(pagesPerSheet)) ? Number(pagesPerSheet) : 1;
  const sheetsPerCopy = Math.ceil(selectedPagesCount / nUp);

  if (colorMode === 'auto') {
    if (!Number.isInteger(colorPagesCount) || !Number.isInteger(bwPagesCount) || colorPagesCount < 0 || bwPagesCount < 0 || colorPagesCount + bwPagesCount !== selectedPagesCount) {
      throw Errors.unsupportedOption('Smart Color Split page counts must sum to selectedPagesCount.');
    }
    const colorRule = pricingRules.find(
      (r) => r.is_active && r.paper_size === paperSize && r.color_mode === 'color' && r.duplex === Boolean(duplex)
    );
    const bwRule = pricingRules.find(
      (r) => r.is_active && r.paper_size === paperSize && r.color_mode === 'bw' && r.duplex === Boolean(duplex)
    );
    if (!colorRule || !bwRule) {
      throw Errors.unsupportedOption(`No active pricing rules for ${paperSize} / auto / ${duplex ? 'duplex' : 'single-sided'}.`);
    }

    let colorSheets = colorPagesCount;
    let bwSheets = bwPagesCount;
    if (nUp > 1) {
      colorSheets = colorPagesCount === 0 ? 0 : Math.min(sheetsPerCopy, Math.ceil(colorPagesCount / nUp));
      bwSheets = Math.max(0, sheetsPerCopy - colorSheets);
    }

    const totalPagesPrinted = sheetsPerCopy * copies;
    const perCopyPaise = (colorSheets * colorRule.price_per_page_paise) + (bwSheets * bwRule.price_per_page_paise);
    const grossAmountPaise = perCopyPaise * copies;
    const bulkDiscountPaise = totalPagesPrinted >= 50 ? Math.round(grossAmountPaise * 0.10) : 0;
    const totalAmountPaise = grossAmountPaise - bulkDiscountPaise;

    return {
      unitPricePaise: Math.round(perCopyPaise / Math.max(1, sheetsPerCopy)),
      totalPagesPrinted,
      sheetsPerCopy,
      colorSheets,
      bwSheets,
      bulkDiscountPaise,
      totalAmountPaise,
      currency: 'INR'
    };
  }

  const rule = pricingRules.find(
    (r) => r.is_active && r.paper_size === paperSize && r.color_mode === colorMode && r.duplex === Boolean(duplex)
  );

  if (!rule) {
    throw Errors.unsupportedOption(`No active pricing rule for ${paperSize} / ${colorMode} / ${duplex ? 'duplex' : 'single-sided'}.`);
  }

  const unitPricePaise = rule.price_per_page_paise;
  const totalPagesPrinted = sheetsPerCopy * copies;
  const grossAmountPaise = unitPricePaise * totalPagesPrinted;
  const bulkDiscountPaise = totalPagesPrinted >= 50 ? Math.round(grossAmountPaise * 0.10) : 0;
  const totalAmountPaise = grossAmountPaise - bulkDiscountPaise;

  return {
    unitPricePaise,
    totalPagesPrinted,
    sheetsPerCopy,
    bulkDiscountPaise,
    totalAmountPaise,
    currency: 'INR'
  };
}

/**
 * Ensures a printer has enough paper, ink/toner, and is online before accepting a job or payment.
 */
export function assertPrinterCanAcceptJob(printer, sheetsNeeded, availableSheets) {
  if (!printer || !printer.is_enabled) {
    throw Errors.conflict('Selected printer station is unavailable. Please switch stations.');
  }
  const status = String(printer.status || 'online').toLowerCase();
  if (status === 'out_of_toner' || Number(printer.toner_level ?? 100) <= 0) {
    throw Errors.conflict('This station is out of ink/toner. Payment collection is paused until refilled.');
  }
  if (status === 'out_of_paper' || Number(printer.paper_level ?? 100) <= 0 || sheetsNeeded > availableSheets) {
    throw Errors.conflict(
      `This station needs a paper refill (only ${availableSheets} sheets available). Please switch stations or wait for a refill.`
    );
  }
  if (['offline', 'error', 'maintenance'].includes(status)) {
    throw Errors.conflict(`This station is currently ${status}. Payment collection is paused — please switch stations.`);
  }
}
