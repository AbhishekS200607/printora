/**
 * Pure JavaScript Programmatic QR Code SVG Generator (ISO/IEC 18004, Byte mode, EC Level L).
 * Generates crisp, scannable vector QR codes without external images or APIs.
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(ecCount) {
  let poly = [1];
  for (let i = 0; i < ecCount; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Uint8Array(data.length + ecCount);
  res.set(data);
  for (let i = 0; i < data.length; i++) {
    const factor = res[i];
    if (factor !== 0) {
      for (let j = 0; j < gen.length; j++) {
        res[i + j] ^= gfMul(gen[j], factor);
      }
    }
  }
  return res.slice(data.length);
}

// Versions 1..6 (EC Level L: [dataBytes, ecBytesPerBlock, alignmentCenters])
const VERSIONS = [
  null,
  { size: 21, dataBytes: 19, ecBytes: 7, align: [] },
  { size: 25, dataBytes: 34, ecBytes: 10, align: [6, 18] },
  { size: 29, dataBytes: 55, ecBytes: 15, align: [6, 22] },
  { size: 33, dataBytes: 80, ecBytes: 20, align: [6, 26] },
  { size: 37, dataBytes: 108, ecBytes: 26, align: [6, 30] },
  { size: 41, dataBytes: 136, ecBytes: 18, blocks: 2, align: [6, 34] }
];

function encodeData(text) {
  const bytes = new TextEncoder().encode(text);
  let verIdx = 1;
  while (verIdx < VERSIONS.length) {
    const v = VERSIONS[verIdx];
    const cap = v.dataBytes - 2; // 4-bit mode + 8-bit length + 4-bit terminator ~= 2 bytes
    if (bytes.length <= cap) break;
    verIdx++;
  }
  if (verIdx >= VERSIONS.length) {
    throw new Error('QR payload too long for versions 1-6');
  }

  const v = VERSIONS[verIdx];
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);
  pushBits(0, Math.min(4, v.dataBytes * 8 - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    codewords.push(byte);
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (codewords.length < v.dataBytes) {
    codewords.push(padBytes[padIdx % 2]);
    padIdx++;
  }

  const blocks = v.blocks || 1;
  const blockLen = Math.floor(v.dataBytes / blocks);
  const dataBlocks = [];
  const ecBlocks = [];
  for (let b = 0; b < blocks; b++) {
    const slice = codewords.slice(b * blockLen, (b + 1) * blockLen);
    dataBlocks.push(slice);
    ecBlocks.push(Array.from(rsEncode(slice, v.ecBytes)));
  }

  const interleaved = [];
  for (let i = 0; i < blockLen; i++) {
    for (let b = 0; b < blocks; b++) interleaved.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < v.ecBytes; i++) {
    for (let b = 0; b < blocks; b++) interleaved.push(ecBlocks[b][i]);
  }

  return { version: verIdx, size: v.size, align: v.align, codewords: interleaved };
}

function createMatrix(qr) {
  const { size, align, codewords } = qr;
  const grid = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  function setFinder(r, c) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const rr = r + dr;
        const cc = c + dc;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const isCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        grid[rr][cc] = inOuter && (isBorder || isCenter) ? 1 : 0;
        reserved[rr][cc] = 1;
      }
    }
  }

  setFinder(0, 0);
  setFinder(0, size - 7);
  setFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    grid[6][i] = i % 2 === 0 ? 1 : 0;
    reserved[6][i] = 1;
    grid[i][6] = i % 2 === 0 ? 1 : 0;
    reserved[i][6] = 1;
  }

  // Dark module
  grid[size - 8][8] = 1;
  reserved[size - 8][8] = 1;

  // Alignment patterns
  for (const r of align) {
    for (const c of align) {
      if (reserved[r][c]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const isEdge = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
          grid[r + dr][c + dc] = isEdge ? 1 : 0;
          reserved[r + dr][c + dc] = 1;
        }
      }
    }
  }

  // Reserve format info
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      reserved[8][i] = 1;
      reserved[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 1 - i] = 1;
    reserved[size - 1 - i][8] = 1;
  }

  // Place data bits (mask 0: (r + c) % 2 === 0)
  const bits = [];
  for (const cw of codewords) {
    for (let b = 7; b >= 0; b--) bits.push((cw >> b) & 1);
  }

  let bitIdx = 0;
  let dirUp = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let i = 0; i < size; i++) {
      const row = dirUp ? size - 1 - i : i;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (!reserved[row][c]) {
          const bit = bitIdx < bits.length ? bits[bitIdx++] : 0;
          grid[row][c] = (row + c) % 2 === 0 ? bit ^ 1 : bit;
        }
      }
    }
    dirUp = !dirUp;
  }

  // Format info for EC Level L (01) + Mask 0 (000) -> 15-bit BCH: 0x77c4 (111011111000100)
  const fmt = 0x77c4;
  for (let i = 0; i < 15; i++) {
    const bit = (fmt >> (14 - i)) & 1;
    if (i < 6) grid[i][8] = bit;
    else if (i < 8) grid[i + 1][8] = bit;
    else grid[size - 15 + i][8] = bit;

    if (i < 8) grid[8][size - 1 - i] = bit;
    else if (i < 9) grid[8][15 - i] = bit;
    else grid[8][14 - i] = bit;
  }

  return grid;
}

export function renderQrSvg(text, { sizePx = 196, fg = '#171C19', bg = '#FFFFFF' } = {}) {
  const qr = encodeData(text);
  const matrix = createMatrix(qr);
  const n = matrix.length;
  const quiet = 2;
  const total = n + quiet * 2;

  let paths = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c] === 1) {
        paths += `M${c + quiet},${r + quiet}h1v1h-1z`;
      }
    }
  }

  return `
    <svg xmlns="http://www.w3.org/2000/svg"
         viewBox="0 0 ${total} ${total}"
         width="${sizePx}" height="${sizePx}"
         role="img"
         aria-label="Dynamic Demo Payment QR Code"
         shape-rendering="crispEdges">
      <rect width="${total}" height="${total}" fill="${bg}" rx="1.5" />
      <path d="${paths}" fill="${fg}" />
    </svg>
  `;
}
