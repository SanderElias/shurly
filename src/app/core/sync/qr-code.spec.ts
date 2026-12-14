import {
  buildQrSvgRender,
  computeFormatBits,
  computeReedSolomonDivisor,
  computeReedSolomonRemainder,
  computeVersionBits,
  encodeQrCode,
  gfMultiply,
} from './qr-code';

function evalPolyGf(coeffs: Uint8Array, x: number): number {
  let acc = 0;
  for (const c of coeffs) {
    acc = gfMultiply(acc, x) ^ c;
  }
  return acc;
}

describe('QR Code encoder (ISO/IEC 18004 Byte Mode, ECC H)', () => {
  it('matches ISO/IEC 18004 BCH format and version test vectors', () => {
    // ISO/IEC 18004 Table C.1: Level M (00) mask 0 -> 0x5412; Level H (10) mask 0 -> 0x1689
    expect(computeFormatBits(0b00, 0)).toBe(0x5412);
    expect(computeFormatBits(0b10, 0)).toBe(0x1689);
    expect(computeFormatBits(0b10, 5)).toBe(0x0255);

    // ISO/IEC 18004 Annex D: Version 7 -> 0x07c94, Version 8 -> 0x085bc, Version 10 -> 0x0a4d3
    expect(computeVersionBits(7)).toBe(0x07c94);
    expect(computeVersionBits(8)).toBe(0x085bc);
    expect(computeVersionBits(10)).toBe(0x0a4d3);
  });

  it('produces valid Reed-Solomon codewords with zero syndromes across all roots', () => {
    const data = new Uint8Array([0x40, 0xd2, 0x75, 0x47, 0x76, 0x17, 0x32, 0x06, 0x27]);
    const degree = 17; // Version 1-H EC length
    const divisor = computeReedSolomonDivisor(degree);
    const ec = computeReedSolomonRemainder(data, divisor);

    const fullBlock = new Uint8Array(data.length + ec.length);
    fullBlock.set(data, 0);
    fullBlock.set(ec, data.length);

    // Evaluate codeword polynomial at alpha^0 .. alpha^(degree-1)
    let root = 1;
    for (let i = 0; i < degree; i++) {
      expect(evalPolyGf(fullBlock, root)).toBe(0);
      root = gfMultiply(root, 2);
    }
  });

  it('encodes finder patterns, timing patterns, dark module, and matching format copies', () => {
    const inviteUrl =
      'https://shurly.selias.dev/sync#invite=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';
    const qr = encodeQrCode(inviteUrl);

    // 81 bytes at ECC-H fits in Version 8 (49x49)
    expect(qr.version).toBe(8);
    expect(qr.size).toBe(49);

    // Top-left, top-right, and bottom-left finder centers (dark 3x3 surrounded by light ring)
    expect(qr.modules[3][3]).toBe(true);
    expect(qr.modules[3][qr.size - 4]).toBe(true);
    expect(qr.modules[qr.size - 4][3]).toBe(true);
    expect(qr.modules[0][7]).toBe(false); // light separator
    expect(qr.modules[7][0]).toBe(false);

    // Always-dark module at (size - 8, 8)
    expect(qr.modules[qr.size - 8][8]).toBe(true);

    // Verify Copy 1 and Copy 2 of the 15-bit format information match identically
    let copy1 = 0;
    for (let i = 0; i <= 5; i++) copy1 = (copy1 << 1) | (qr.modules[8][i] ? 1 : 0);
    copy1 = (copy1 << 1) | (qr.modules[8][7] ? 1 : 0);
    copy1 = (copy1 << 1) | (qr.modules[8][8] ? 1 : 0);
    copy1 = (copy1 << 1) | (qr.modules[7][8] ? 1 : 0);
    for (let i = 5; i >= 0; i--) copy1 = (copy1 << 1) | (qr.modules[i][8] ? 1 : 0);

    let copy2 = 0;
    for (let i = 0; i < 7; i++) copy2 = (copy2 << 1) | (qr.modules[qr.size - 1 - i][8] ? 1 : 0);
    for (let i = 0; i < 8; i++) copy2 = (copy2 << 1) | (qr.modules[8][qr.size - 8 + i] ? 1 : 0);

    expect(copy1).toBe(copy2);

    // Unmask format info to confirm ECC level H (0b10)
    const unmaskedFormat = copy1 ^ 0x5412;
    const ecBits = (unmaskedFormat >>> 13) & 0b11;
    expect(ecBits).toBe(0b10);

    // Verify Version 8 BCH bits in both version blocks (top-right and bottom-left)
    let trVersion = 0;
    let blVersion = 0;
    for (let i = 17; i >= 0; i--) {
      const a = qr.size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      blVersion = (blVersion << 1) | (qr.modules[a][b] ? 1 : 0);
      trVersion = (trVersion << 1) | (qr.modules[b][a] ? 1 : 0);
    }
    expect(trVersion).toBe(computeVersionBits(8));
    expect(blVersion).toBe(computeVersionBits(8));
  });

  it('supports long custom-domain invite URLs (Versions 10+ with 16-bit length header)', () => {
    const longUrl =
      'https://bookmarks.my-custom-self-hosted-domain.example.org/sync#invite=' +
      'A'.repeat(43);
    const qr = encodeQrCode(longUrl);
    expect(qr.version).toBeGreaterThanOrEqual(10);
    expect(qr.size).toBe(qr.version * 4 + 17);
  });

  it('round-trips masked QR matrix back to exact payload and valid RS blocks across versions', () => {
    const samples = [
      { text: 'Hi!', expectedVersion: 1, numBlocks: 1, ecLen: 17, align: [] as number[] },
      {
        text: 'https://shurly.selias.dev/sync#invite=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE',
        expectedVersion: 8,
        numBlocks: 6,
        ecLen: 26,
        align: [6, 24, 42],
      },
      {
        text: 'https://bookmarks.custom.example.org/sync#invite=0123456789abcdef0123456789abcdef0123456789a',
        expectedVersion: 9,
        numBlocks: 8,
        ecLen: 24,
        align: [6, 26, 46],
      },
      {
        text: 'https://bookmarks.my-custom-self-hosted-domain.example.org/sync#invite=0123456789abcdef0123456789abcdef0123456789a',
        expectedVersion: 10,
        numBlocks: 8,
        ecLen: 28,
        align: [6, 28, 50],
      },
    ];

    const maskFn = (mask: number, r: number, c: number): boolean => {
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
    };

    for (const sample of samples) {
      const qr = encodeQrCode(sample.text);
      expect(qr.version).toBe(sample.expectedVersion);
      const { size, modules } = qr;

      // Read mask from format info Copy 1
      let fmt = 0;
      for (let i = 0; i <= 5; i++) fmt = (fmt << 1) | (modules[8][i] ? 1 : 0);
      fmt = (fmt << 1) | (modules[8][7] ? 1 : 0);
      fmt = (fmt << 1) | (modules[8][8] ? 1 : 0);
      fmt = (fmt << 1) | (modules[7][8] ? 1 : 0);
      for (let i = 5; i >= 0; i--) fmt = (fmt << 1) | (modules[i][8] ? 1 : 0);
      const mask = ((fmt ^ 0x5412) >>> 10) & 0b111;

      // Mark function regions independently
      const fn = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
      for (let i = 0; i < size; i++) {
        fn[6][i] = true;
        fn[i][6] = true;
      }
      for (let r = 0; r < 9; r++) {
        for (let c = 0; c < 9; c++) fn[r][c] = true;
      }
      for (let r = 0; r < 9; r++) {
        for (let c = size - 8; c < size; c++) fn[r][c] = true;
      }
      for (let r = size - 8; r < size; r++) {
        for (let c = 0; c < 9; c++) fn[r][c] = true;
      }
      if (qr.version >= 7) {
        for (let i = 0; i < 6; i++) {
          for (let j = size - 11; j < size - 8; j++) {
            fn[i][j] = true;
            fn[j][i] = true;
          }
        }
      }
      const last = sample.align.length - 1;
      for (let i = 0; i < sample.align.length; i++) {
        for (let j = 0; j < sample.align.length; j++) {
          if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
          for (let dr = -2; dr <= 2; dr++) {
            for (let dc = -2; dc <= 2; dc++) {
              fn[sample.align[i] + dr][sample.align[j] + dc] = true;
            }
          }
        }
      }

      // Extract unmasked zigzag bits
      const bits: number[] = [];
      let upward = true;
      for (let right = size - 1; right >= 1; right -= 2) {
        if (right === 6) right = 5;
        for (let vert = 0; vert < size; vert++) {
          const row = upward ? size - 1 - vert : vert;
          for (let j = 0; j < 2; j++) {
            const col = right - j;
            if (!fn[row][col]) {
              const bit = modules[row][col] !== maskFn(mask, row, col) ? 1 : 0;
              bits.push(bit);
            }
          }
        }
        upward = !upward;
      }

      const totalCw = Math.floor(bits.length / 8);
      const cw = new Uint8Array(totalCw);
      for (let i = 0; i < totalCw; i++) {
        let v = 0;
        for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b];
        cw[i] = v;
      }

      // De-interleave data & EC blocks and verify zero RS syndromes on EVERY block
      const totalDataCw = totalCw - sample.numBlocks * sample.ecLen;
      const shortLen = Math.floor(totalDataCw / sample.numBlocks);
      const numShort = sample.numBlocks - (totalDataCw % sample.numBlocks);
      const dataBlocks = Array.from({ length: sample.numBlocks }, (_, idx) =>
        new Uint8Array(shortLen + (idx < numShort ? 0 : 1)),
      );
      const ecBlocks = Array.from(
        { length: sample.numBlocks },
        () => new Uint8Array(sample.ecLen),
      );

      let pos = 0;
      const maxLen = shortLen + (numShort < sample.numBlocks ? 1 : 0);
      for (let i = 0; i < maxLen; i++) {
        for (let b = 0; b < sample.numBlocks; b++) {
          if (i < dataBlocks[b].length) dataBlocks[b][i] = cw[pos++];
        }
      }
      for (let i = 0; i < sample.ecLen; i++) {
        for (let b = 0; b < sample.numBlocks; b++) {
          ecBlocks[b][i] = cw[pos++];
        }
      }

      for (let b = 0; b < sample.numBlocks; b++) {
        const block = new Uint8Array(dataBlocks[b].length + ecBlocks[b].length);
        block.set(dataBlocks[b], 0);
        block.set(ecBlocks[b], dataBlocks[b].length);
        let root = 1;
        for (let k = 0; k < sample.ecLen; k++) {
          expect(evalPolyGf(block, root)).toBe(0);
          root = gfMultiply(root, 2);
        }
      }

      // Reconstruct Byte-mode UTF-8 payload
      const flatData = new Uint8Array(totalDataCw);
      let off = 0;
      for (const db of dataBlocks) {
        flatData.set(db, off);
        off += db.length;
      }
      const dataBits: number[] = [];
      for (const byte of flatData) {
        for (let b = 7; b >= 0; b--) dataBits.push((byte >>> b) & 1);
      }
      const readBits = (start: number, len: number): number => {
        let v = 0;
        for (let i = 0; i < len; i++) v = (v << 1) | dataBits[start + i];
        return v;
      };
      expect(readBits(0, 4)).toBe(0b0100); // Byte mode
      const countBits = qr.version <= 9 ? 8 : 16;
      const byteLen = readBits(4, countBits);
      const payload = new Uint8Array(byteLen);
      for (let i = 0; i < byteLen; i++) {
        payload[i] = readBits(4 + countBits + i * 8, 8);
      }
      expect(new TextDecoder().decode(payload)).toBe(sample.text);
    }
  });

  it('renders an SVG path with quiet zone and centered logo cutout', () => {
    const inviteUrl =
      'https://shurly.selias.dev/sync#invite=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';
    const svg = buildQrSvgRender(inviteUrl);

    expect(svg.size).toBe(49);
    expect(svg.quietZone).toBe(4);
    expect(svg.viewBoxSize).toBe(57);
    expect(svg.cutoutSize).toBeGreaterThanOrEqual(9);
    expect(svg.cutoutSize % 2).toBe(1);
    expect(svg.cutoutStart).toBe(Math.floor((svg.viewBoxSize - svg.cutoutSize) / 2));

    // Ensure no dark module is emitted inside the logo cutout center
    const center = Math.floor(svg.viewBoxSize / 2);
    expect(svg.pathData).not.toContain(`M${center},${center}h1v1h-1z`);
    // Ensure top-left finder origin (4,4) IS present
    expect(svg.pathData).toContain('M4,4h1v1h-1z');
  });
});
