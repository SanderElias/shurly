/**
 * Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level H).
 *
 * ECC Level H provides 30% error recovery capacity, which allows safely
 * placing a centered brand logo (~22-25% of width, <8% of total area)
 * while keeping phone cameras scanning reliably.
 *
 * Supports Versions 1-15 (up to 220 UTF-8 bytes — plenty for ShURLy invite URLs).
 */

export interface QrMatrix {
  readonly version: number;
  readonly size: number;
  readonly modules: readonly (readonly boolean[])[];
}

export interface QrSvgRender {
  readonly size: number;
  readonly quietZone: number;
  readonly viewBoxSize: number;
  readonly pathData: string;
  readonly cutoutStart: number;
  readonly cutoutSize: number;
}

interface VersionEcSpec {
  readonly ecCodewordsPerBlock: number;
  readonly numBlocks: number;
}

/** ISO/IEC 18004 Table 9 — ECC Level H (30%) for Versions 1-15. */
const ECC_H_SPECS: readonly (VersionEcSpec | null)[] = [
  null, // 0 (unused)
  { ecCodewordsPerBlock: 17, numBlocks: 1 }, // v1: 9 data cw
  { ecCodewordsPerBlock: 28, numBlocks: 1 }, // v2: 16 data cw
  { ecCodewordsPerBlock: 22, numBlocks: 2 }, // v3: 26 data cw
  { ecCodewordsPerBlock: 16, numBlocks: 4 }, // v4: 36 data cw
  { ecCodewordsPerBlock: 22, numBlocks: 4 }, // v5: 46 data cw
  { ecCodewordsPerBlock: 28, numBlocks: 4 }, // v6: 60 data cw
  { ecCodewordsPerBlock: 26, numBlocks: 5 }, // v7: 66 data cw
  { ecCodewordsPerBlock: 26, numBlocks: 6 }, // v8: 86 data cw
  { ecCodewordsPerBlock: 24, numBlocks: 8 }, // v9: 100 data cw
  { ecCodewordsPerBlock: 28, numBlocks: 8 }, // v10: 122 data cw
  { ecCodewordsPerBlock: 24, numBlocks: 11 }, // v11: 140 data cw
  { ecCodewordsPerBlock: 28, numBlocks: 11 }, // v12: 158 data cw
  { ecCodewordsPerBlock: 22, numBlocks: 16 }, // v13: 180 data cw
  { ecCodewordsPerBlock: 24, numBlocks: 16 }, // v14: 197 data cw
  { ecCodewordsPerBlock: 24, numBlocks: 18 }, // v15: 223 data cw
];

/** ISO/IEC 18004 Annex E alignment pattern center coordinates (Versions 1-15). */
const ALIGNMENT_POSITIONS: readonly (readonly number[])[] = [
  [], // 0
  [], // v1
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
];

/** Format indicator bits for ECC Level H = 10 (binary). */
const ECC_H_FORMAT_BITS = 0b10;

export function gfMultiply(a: number, b: number): number {
  let result = 0;
  for (let i = 7; i >= 0; i--) {
    result = (result << 1) ^ ((result >>> 7) * 0x11d);
    result ^= ((b >>> i) & 1) * a;
  }
  return result;
}

export function computeReedSolomonDivisor(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;

  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMultiply(result[j], root);
      if (j + 1 < degree) {
        result[j] ^= result[j + 1];
      }
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

export function computeReedSolomonRemainder(data: Uint8Array, divisor: Uint8Array): Uint8Array {
  const result = new Uint8Array(divisor.length);
  for (const byte of data) {
    const factor = byte ^ result[0];
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    for (let i = 0; i < divisor.length; i++) {
      result[i] ^= gfMultiply(divisor[i], factor);
    }
  }
  return result;
}

export function computeFormatBits(ecFormatBits: number, mask: number): number {
  const data = ((ecFormatBits & 0b11) << 3) | (mask & 0b111);
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

export function computeVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function getRawDataModuleCount(version: number): number {
  const size = version * 4 + 17;
  let modules = size * size - 3 * 64 - 2 * (size - 16) - 31;
  if (version >= 7) {
    modules -= 36;
  }
  const alignCount = ALIGNMENT_POSITIONS[version].length;
  if (alignCount > 0) {
    modules -= (alignCount * alignCount - 3) * 25 - 2 * (alignCount - 2) * 5;
  }
  return modules;
}

function getDataCodewordCapacity(version: number): number {
  const spec = ECC_H_SPECS[version];
  if (!spec) {
    throw new Error(`Unsupported QR version ${version}.`);
  }
  const totalCodewords = Math.floor(getRawDataModuleCount(version) / 8);
  return totalCodewords - spec.ecCodewordsPerBlock * spec.numBlocks;
}

function selectVersionForBytes(byteLength: number): number {
  for (let version = 1; version < ECC_H_SPECS.length; version++) {
    const dataCwCapacity = getDataCodewordCapacity(version);
    const headerBits = version <= 9 ? 4 + 8 : 4 + 16;
    const neededBits = headerBits + byteLength * 8;
    if (neededBits <= dataCwCapacity * 8) {
      return version;
    }
  }
  throw new Error('Input is too long for QR Code versions 1-15 at ECC Level H.');
}

function appendBits(target: number[], value: number, length: number): void {
  for (let i = length - 1; i >= 0; i--) {
    target.push((value >>> i) & 1);
  }
}

function encodeDataCodewords(bytes: Uint8Array, version: number): Uint8Array {
  const capacityCodewords = getDataCodewordCapacity(version);
  const capacityBits = capacityCodewords * 8;
  const bits: number[] = [];

  // Mode indicator: Byte mode (0100)
  appendBits(bits, 0b0100, 4);
  // Character count indicator: 8 bits for v1-9, 16 bits for v10-26
  appendBits(bits, bytes.length, version <= 9 ? 8 : 16);

  for (const byte of bytes) {
    appendBits(bits, byte, 8);
  }

  // Terminator (up to 4 zero bits)
  const terminatorLen = Math.min(4, capacityBits - bits.length);
  appendBits(bits, 0, terminatorLen);

  // Pad to byte boundary
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  // Convert bits to bytes and pad with alternating 0xEC / 0x11
  const out = new Uint8Array(capacityCodewords);
  const byteCount = bits.length / 8;
  for (let i = 0; i < byteCount; i++) {
    let val = 0;
    for (let b = 0; b < 8; b++) {
      val = (val << 1) | bits[i * 8 + b];
    }
    out[i] = val;
  }

  for (let i = byteCount; i < capacityCodewords; i++) {
    out[i] = (i - byteCount) % 2 === 0 ? 0xec : 0x11;
  }

  return out;
}

export function interleaveBlocks(dataCodewords: Uint8Array, version: number): Uint8Array {
  const spec = ECC_H_SPECS[version]!;
  const totalCodewords = Math.floor(getRawDataModuleCount(version) / 8);
  const numBlocks = spec.numBlocks;
  const ecLen = spec.ecCodewordsPerBlock;
  const shortBlockDataLen = Math.floor(dataCodewords.length / numBlocks);
  const numShortBlocks = numBlocks - (dataCodewords.length % numBlocks);

  const divisor = computeReedSolomonDivisor(ecLen);
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];

  let offset = 0;
  for (let i = 0; i < numBlocks; i++) {
    const blockDataLen = shortBlockDataLen + (i < numShortBlocks ? 0 : 1);
    const blockData = dataCodewords.subarray(offset, offset + blockDataLen);
    offset += blockDataLen;
    dataBlocks.push(blockData);
    ecBlocks.push(computeReedSolomonRemainder(blockData, divisor));
  }

  const interleaved = new Uint8Array(totalCodewords);
  let pos = 0;

  const maxDataLen = shortBlockDataLen + (numShortBlocks < numBlocks ? 1 : 0);
  for (let i = 0; i < maxDataLen; i++) {
    for (let b = 0; b < numBlocks; b++) {
      if (i < dataBlocks[b].length) {
        interleaved[pos++] = dataBlocks[b][i];
      }
    }
  }

  for (let i = 0; i < ecLen; i++) {
    for (let b = 0; b < numBlocks; b++) {
      interleaved[pos++] = ecBlocks[b][i];
    }
  }

  return interleaved;
}

function createEmptyGrid(size: number): boolean[][] {
  return Array.from({ length: size }, () => Array<boolean>(size).fill(false));
}

function drawFunctionPatterns(
  version: number,
  modules: boolean[][],
  isFunction: boolean[][],
): void {
  const size = modules.length;

  const setFunction = (r: number, c: number, dark: boolean) => {
    modules[r][c] = dark;
    isFunction[r][c] = true;
  };

  // Timing patterns
  for (let i = 0; i < size; i++) {
    setFunction(6, i, i % 2 === 0);
    setFunction(i, 6, i % 2 === 0);
  }

  // 3 Finder patterns + 1-module light separators
  const drawFinder = (centerR: number, centerC: number) => {
    for (let dr = -4; dr <= 4; dr++) {
      for (let dc = -4; dc <= 4; dc++) {
        const r = centerR + dr;
        const c = centerC + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) {
          continue;
        }
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        setFunction(r, c, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(3, size - 4);
  drawFinder(size - 4, 3);

  // Alignment patterns
  const alignCoords = ALIGNMENT_POSITIONS[version];
  const lastIdx = alignCoords.length - 1;
  for (let i = 0; i < alignCoords.length; i++) {
    for (let j = 0; j < alignCoords.length; j++) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === lastIdx) ||
        (i === lastIdx && j === 0)
      ) {
        continue;
      }
      const cr = alignCoords[i];
      const cc = alignCoords[j];
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunction(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info strips (filled in after mask selection) + dark module
  drawFormatBits(modules, isFunction, 0);

  // Version info blocks (v7+)
  if (version >= 7) {
    const bits = computeVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunction(a, b, dark);
      setFunction(b, a, dark);
    }
  }
}

function drawFormatBits(modules: boolean[][], isFunction: boolean[][], mask: number): void {
  const size = modules.length;
  const bits = computeFormatBits(ECC_H_FORMAT_BITS, mask);

  const set = (r: number, c: number, dark: boolean) => {
    modules[r][c] = dark;
    isFunction[r][c] = true;
  };

  // Copy 1: around top-left finder
  // Bit 14 (MSB) at (8,0) .. bit 8 at (8,7), bit 7 at (8,8), bit 6 at (7,8) .. bit 0 (LSB) at (0,8)
  for (let i = 0; i <= 5; i++) {
    set(8, i, ((bits >>> (14 - i)) & 1) === 1);
  }
  set(8, 7, ((bits >>> 8) & 1) === 1);
  set(8, 8, ((bits >>> 7) & 1) === 1);
  set(7, 8, ((bits >>> 6) & 1) === 1);
  for (let i = 0; i <= 5; i++) {
    set(5 - i, 8, ((bits >>> (5 - i)) & 1) === 1);
  }

  // Copy 2: bottom-left vertical (bits 14..8) + dark module + top-right horizontal (bits 7..0)
  for (let i = 0; i < 7; i++) {
    set(size - 1 - i, 8, ((bits >>> (14 - i)) & 1) === 1);
  }
  set(size - 8, 8, true); // Always-dark module
  for (let i = 0; i < 8; i++) {
    set(8, size - 8 + i, ((bits >>> (7 - i)) & 1) === 1);
  }
}

function placeCodewords(
  codewords: Uint8Array,
  modules: boolean[][],
  isFunction: boolean[][],
): void {
  const size = modules.length;
  const totalBits = codewords.length * 8;
  let bitIndex = 0;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) {
      right = 5;
    }

    for (let vert = 0; vert < size; vert++) {
      const row = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const col = right - j;
        if (!isFunction[row][col]) {
          let dark = false;
          if (bitIndex < totalBits) {
            dark = ((codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1) === 1;
          }
          modules[row][col] = dark;
          bitIndex++;
        }
      }
    }
    upward = !upward;
  }
}

function shouldFlipMask(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function applyMask(modules: boolean[][], isFunction: boolean[][], mask: number): void {
  const size = modules.length;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!isFunction[r][c] && shouldFlipMask(mask, r, c)) {
        modules[r][c] = !modules[r][c];
      }
    }
  }
}

function evaluatePenalty(modules: boolean[][]): number {
  const size = modules.length;
  let penalty = 0;

  // Rule 1: 5+ consecutive same-color modules in rows and columns
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) {
          penalty += 3 + (runLen - 5);
        }
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) {
      penalty += 3 + (runLen - 5);
    }
  }

  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) {
          penalty += 3 + (runLen - 5);
        }
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) {
      penalty += 3 + (runLen - 5);
    }
  }

  // Rule 2: 2x2 same-color blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const color = modules[r][c];
      if (
        color === modules[r][c + 1] &&
        color === modules[r + 1][c] &&
        color === modules[r + 1][c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: Finder-like 1:1:3:1:1 patterns with 4 light modules on either side
  const matchesFinder = (get: (idx: number) => boolean): boolean => {
    const a =
      get(0) &&
      !get(1) &&
      get(2) &&
      get(3) &&
      get(4) &&
      !get(5) &&
      get(6) &&
      !get(7) &&
      !get(8) &&
      !get(9) &&
      !get(10);
    const b =
      !get(0) &&
      !get(1) &&
      !get(2) &&
      !get(3) &&
      get(4) &&
      !get(5) &&
      get(6) &&
      get(7) &&
      get(8) &&
      !get(9) &&
      get(10);
    return a || b;
  };

  for (let r = 0; r < size; r++) {
    for (let c = 0; c <= size - 11; c++) {
      if (matchesFinder((k) => modules[r][c + k])) {
        penalty += 40;
      }
    }
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r <= size - 11; r++) {
      if (matchesFinder((k) => modules[r + k][c])) {
        penalty += 40;
      }
    }
  }

  // Rule 4: Dark/light ratio balance
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) {
        darkCount++;
      }
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

export function encodeQrCode(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const version = selectVersionForBytes(bytes.length);
  const size = version * 4 + 17;

  const dataCodewords = encodeDataCodewords(bytes, version);
  const allCodewords = interleaveBlocks(dataCodewords, version);

  const modules = createEmptyGrid(size);
  const isFunction = createEmptyGrid(size);
  drawFunctionPatterns(version, modules, isFunction);
  placeCodewords(allCodewords, modules, isFunction);

  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;

  for (let mask = 0; mask < 8; mask++) {
    applyMask(modules, isFunction, mask);
    drawFormatBits(modules, isFunction, mask);
    const penalty = evaluatePenalty(modules);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
    }
    applyMask(modules, isFunction, mask); // XOR back to unmasked state
  }

  applyMask(modules, isFunction, bestMask);
  drawFormatBits(modules, isFunction, bestMask);

  return { version, size, modules };
}

/**
 * Builds a single SVG path for all dark modules with a 4-module quiet zone
 * and an optional centered square cutout for the ShURLy logo.
 */
export function buildQrSvgRender(
  text: string,
  options: { quietZone?: number; logoCutoutRatio?: number } = {},
): QrSvgRender {
  const quietZone = options.quietZone ?? 4;
  const logoCutoutRatio = options.logoCutoutRatio ?? 0.24;
  const qr = encodeQrCode(text);
  const { size, modules } = qr;

  // Keep cutout odd so it aligns symmetrically around the center module.
  let cutoutSize = 0;
  if (logoCutoutRatio > 0 && size >= 25) {
    cutoutSize = Math.floor(size * logoCutoutRatio);
    if (cutoutSize % 2 === 0) {
      cutoutSize = Math.max(1, cutoutSize - 1);
    }
  }

  const cutoutStartInMatrix = Math.floor((size - cutoutSize) / 2);
  const cutoutEndInMatrix = cutoutStartInMatrix + cutoutSize;

  const parts: string[] = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!modules[r][c]) {
        continue;
      }
      if (
        cutoutSize > 0 &&
        r >= cutoutStartInMatrix &&
        r < cutoutEndInMatrix &&
        c >= cutoutStartInMatrix &&
        c < cutoutEndInMatrix
      ) {
        continue;
      }
      parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
    }
  }

  return {
    size,
    quietZone,
    viewBoxSize: size + quietZone * 2,
    pathData: parts.join(''),
    cutoutStart: cutoutStartInMatrix + quietZone,
    cutoutSize,
  };
}
