export function countPagesInRange(pageRange, totalPages, pageColors = null) {
  if (!pageRange || String(pageRange).trim().toLowerCase() === 'all') {
    let colorCount = null;
    let bwCount = null;
    if (Array.isArray(pageColors) && pageColors.length === totalPages) {
      colorCount = pageColors.filter((c) => c === 'color').length;
      bwCount = totalPages - colorCount;
    }
    return { valid: true, count: totalPages, colorCount, bwCount };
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

  let colorCount = null;
  let bwCount = null;
  if (Array.isArray(pageColors) && pageColors.length === totalPages) {
    colorCount = 0;
    bwCount = 0;
    for (const p of selected) {
      if (pageColors[p - 1] === 'color') colorCount++;
      else bwCount++;
    }
  }
  return { valid: true, count: selected.size, colorCount, bwCount };
}

export function computeClientPrice(rules, {
  paperSize,
  colorMode,
  duplex,
  selectedPages,
  copies,
  pagesPerSheet = 1,
  colorPagesCount = null,
  bwPagesCount = null
}) {
  const nUp = [1, 2, 4].includes(Number(pagesPerSheet)) ? Number(pagesPerSheet) : 1;
  const sheetsPerCopy = Math.ceil(selectedPages / nUp);

  if (colorMode === 'auto') {
    const colorRule = rules.find(
      (r) => r.paper_size === paperSize && r.color_mode === 'color' && r.duplex === Boolean(duplex)
    );
    const bwRule = rules.find(
      (r) => r.paper_size === paperSize && r.color_mode === 'bw' && r.duplex === Boolean(duplex)
    );
    if (!colorRule || !bwRule || colorPagesCount === null || bwPagesCount === null) return null;

    let colorSheets = colorPagesCount;
    let bwSheets = bwPagesCount;
    if (nUp > 1) {
      colorSheets = colorPagesCount === 0 ? 0 : Math.min(sheetsPerCopy, Math.ceil(colorPagesCount / nUp));
      bwSheets = Math.max(0, sheetsPerCopy - colorSheets);
    }
    const totalPages = sheetsPerCopy * copies;
    const perCopyPaise = (colorSheets * colorRule.price_per_page_paise) + (bwSheets * bwRule.price_per_page_paise);
    const grossPaise = perCopyPaise * copies;
    const bulkDiscountPaise = totalPages >= 50 ? Math.round(grossPaise * 0.10) : 0;
    return {
      unitPricePaise: Math.round(perCopyPaise / Math.max(1, sheetsPerCopy)),
      totalPages,
      sheetsPerCopy,
      bulkDiscountPaise,
      totalAmountPaise: grossPaise - bulkDiscountPaise
    };
  }

  const rule = rules.find(
    (r) => r.paper_size === paperSize && r.color_mode === colorMode && r.duplex === Boolean(duplex)
  );
  if (!rule) return null;
  const totalPages = sheetsPerCopy * copies;
  const grossPaise = rule.price_per_page_paise * totalPages;
  const bulkDiscountPaise = totalPages >= 50 ? Math.round(grossPaise * 0.10) : 0;
  return {
    unitPricePaise: rule.price_per_page_paise,
    totalPages,
    sheetsPerCopy,
    bulkDiscountPaise,
    totalAmountPaise: grossPaise - bulkDiscountPaise
  };
}
