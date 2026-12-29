import { Errors } from '../utils/errors.js';

/**
 * Validates print options against the target printer's reported capabilities.
 */
export function validateCapabilities(capabilities, options) {
  const { colorMode, duplex, paperSize, copies, selectedPagesCount } = options;

  if (colorMode === 'color' && !capabilities.supports_color) {
    throw Errors.unsupportedOption('Selected printer does not support color printing.');
  }
  if (colorMode === 'bw' && !capabilities.supports_bw) {
    throw Errors.unsupportedOption('Selected printer does not support black-and-white printing.');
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

/**
 * Calculates deterministic integer paise pricing on the backend.
 * Never trusts client-submitted prices.
 */
export function calculatePrintPrice(pricingRules, { paperSize, colorMode, duplex, selectedPagesCount, copies }) {
  const rule = pricingRules.find(
    (r) => r.is_active && r.paper_size === paperSize && r.color_mode === colorMode && r.duplex === Boolean(duplex)
  );

  if (!rule) {
    throw Errors.unsupportedOption(`No active pricing rule for ${paperSize} / ${colorMode} / ${duplex ? 'duplex' : 'single-sided'}.`);
  }

  const unitPricePaise = rule.price_per_page_paise;
  const totalPagesPrinted = selectedPagesCount * copies;
  const totalAmountPaise = unitPricePaise * totalPagesPrinted;

  return {
    unitPricePaise,
    totalPagesPrinted,
    totalAmountPaise,
    currency: 'INR'
  };
}
