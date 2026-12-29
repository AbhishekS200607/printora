export function countPagesInRange(pageRange, totalPages) {
  if (!pageRange || String(pageRange).trim().toLowerCase() === 'all') {
    return { valid: true, count: totalPages };
  }
  const raw = String(pageRange).trim();
  if (!/^[0-9,\s-]+$/.test(raw)) {
    return { valid: false, error: 'Use numbers, commas, and hyphens only (e.g. 1-3, 5).' };
  }
  const selected = new Set();
  const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return { valid: false, error: 'Enter at least one page.' };

  for (const part of parts) {
    if (part.includes('-')) {
      const [s, e] = part.split('-').map((n) => Number(n.trim()));
      if (!Number.isInteger(s) || !Number.isInteger(e) || s < 1 || e > totalPages || s > e) {
        return { valid: false, error: `Range "${part}" must be within 1-${totalPages}.` };
      }
      for (let p = s; p <= e; p++) selected.add(p);
    } else {
      const p = Number(part);
      if (!Number.isInteger(p) || p < 1 || p > totalPages) {
        return { valid: false, error: `Page ${part} must be within 1-${totalPages}.` };
      }
      selected.add(p);
    }
  }
  return { valid: true, count: selected.size };
}

export function computeClientPrice(rules, { paperSize, colorMode, duplex, selectedPages, copies }) {
  const rule = rules.find(
    (r) => r.paper_size === paperSize && r.color_mode === colorMode && r.duplex === Boolean(duplex)
  );
  if (!rule) return null;
  const totalPages = selectedPages * copies;
  return {
    unitPricePaise: rule.price_per_page_paise,
    totalPages,
    totalAmountPaise: rule.price_per_page_paise * totalPages
  };
}
