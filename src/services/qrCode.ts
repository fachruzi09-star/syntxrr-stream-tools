// Pure TypeScript ISO 18004 QR Code Generator (Byte mode, Error Correction Level L, Versions 1-6)
// Zero external dependencies. Used by StreamDeckView to render a genuinely scannable QR code
// encoding the LAN server URL http://<hostIp>:<port>/.

export interface QrMatrixResult {
  version: number;
  size: number;
  modules: boolean[][];
  svg: string;
}

const ALIGNMENT_LOCATIONS: Record<number, number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
};

// Error Correction Level L block structure for Versions 1..6:
// [totalDataCodewords, ecCodewordsPerBlock, group1Blocks, group1DataLen, group2Blocks, group2DataLen]
const ECC_L_TABLE: Record<number, [number, number, number, number, number, number]> = {
  1: [19, 7, 1, 19, 0, 0],
  2: [34, 10, 1, 34, 0, 0],
  3: [55, 15, 1, 55, 0, 0],
  4: [80, 20, 1, 80, 0, 0],
  5: [108, 26, 1, 108, 0, 0],
  6: [136, 18, 2, 68, 0, 0],
};

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function buildRsGeneratorPoly(ecCount: number): number[] {
  let poly = [1];
  for (let i = 0; i < ecCount; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function computeRsRemainder(data: number[], ecCount: number): number[] {
  const gen = buildRsGeneratorPoly(ecCount);
  const res = new Array(ecCount).fill(0);
  for (const b of data) {
    const factor = b ^ res[0];
    res.shift();
    res.push(0);
    for (let i = 0; i < ecCount; i += 1) {
      res[i] ^= gfMul(gen[i + 1], factor);
    }
  }
  return res;
}

function chooseVersion(byteLen: number): number {
  for (let v = 1; v <= 6; v += 1) {
    // Byte mode header is 4 bits mode + 8 bits char count = 12 bits + 4 bits terminator = 2 bytes max overhead
    const capacityBytes = ECC_L_TABLE[v][0] - 2;
    if (byteLen <= capacityBytes) {
      return v;
    }
  }
  throw new Error(`Payload QR terlalu panjang (${byteLen} byte; maks 134 byte).`);
}

function encodeDataCodewords(bytes: Uint8Array, version: number): number[] {
  const [totalDataCodewords] = ECC_L_TABLE[version];
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };

  // Mode: Byte (0100), Length: 8 bits (for versions 1..9)
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) {
    pushBits(b, 8);
  }

  const maxDataBits = totalDataCodewords * 8;
  const terminatorLen = Math.min(4, maxDataBits - bits.length);
  pushBits(0, terminatorLen);

  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j += 1) {
      val = (val << 1) | bits[i + j];
    }
    codewords.push(val);
  }

  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (codewords.length < totalDataCodewords) {
    codewords.push(padBytes[padIdx % 2]);
    padIdx += 1;
  }
  return codewords;
}

function buildFinalBitStream(dataCodewords: number[], version: number): number[] {
  const [, ecPerBlock, g1Blocks, g1Len, g2Blocks, g2Len] = ECC_L_TABLE[version];
  const blocks: number[][] = [];
  const ecBlocks: number[][] = [];

  let offset = 0;
  for (let i = 0; i < g1Blocks; i += 1) {
    const slice = dataCodewords.slice(offset, offset + g1Len);
    offset += g1Len;
    blocks.push(slice);
    ecBlocks.push(computeRsRemainder(slice, ecPerBlock));
  }
  for (let i = 0; i < g2Blocks; i += 1) {
    const slice = dataCodewords.slice(offset, offset + g2Len);
    offset += g2Len;
    blocks.push(slice);
    ecBlocks.push(computeRsRemainder(slice, ecPerBlock));
  }

  const interleaved: number[] = [];
  const maxDataLen = Math.max(g1Len, g2Len);
  for (let col = 0; col < maxDataLen; col += 1) {
    for (const blk of blocks) {
      if (col < blk.length) interleaved.push(blk[col]);
    }
  }
  for (let col = 0; col < ecPerBlock; col += 1) {
    for (const ecBlk of ecBlocks) {
      interleaved.push(ecBlk[col]);
    }
  }

  const bits: number[] = [];
  for (const cw of interleaved) {
    for (let i = 7; i >= 0; i -= 1) {
      bits.push((cw >>> i) & 1);
    }
  }
  return bits;
}

function createMatrix(size: number): (boolean | null)[][] {
  return Array.from({ length: size }, () => Array<boolean | null>(size).fill(null));
}

function placeFinderAndSeparators(matrix: (boolean | null)[][], row: number, col: number): void {
  const size = matrix.length;
  for (let r = -1; r <= 7; r += 1) {
    for (let c = -1; c <= 7; c += 1) {
      const rr = row + r;
      const cc = col + c;
      if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
      const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
      if (!inOuter) {
        matrix[rr][cc] = false;
      } else {
        const isBorder = r === 0 || r === 6 || c === 0 || c === 6;
        const isCenter = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        matrix[rr][cc] = isBorder || isCenter;
      }
    }
  }
}

function placeAlignment(matrix: (boolean | null)[][], row: number, col: number): void {
  for (let r = -2; r <= 2; r += 1) {
    for (let c = -2; c <= 2; c += 1) {
      const rr = row + r;
      const cc = col + c;
      if (matrix[rr][cc] !== null) return;
    }
  }
  for (let r = -2; r <= 2; r += 1) {
    for (let c = -2; c <= 2; c += 1) {
      const isDark = Math.abs(r) === 2 || Math.abs(c) === 2 || (r === 0 && c === 0);
      matrix[row + r][col + c] = isDark;
    }
  }
}

function computeFormatBitsEccL(maskPattern: number): number {
  // ECC L format indicator = 01
  const data = (0b01 << 3) | (maskPattern & 0b111);
  let rem = data << 10;
  const poly = 0b10100110111;
  for (let bit = 14; bit >= 10; bit -= 1) {
    if ((rem >>> bit) & 1) {
      rem ^= poly << (bit - 10);
    }
  }
  const combined = ((data << 10) | rem) ^ 0b101010000010010;
  return combined;
}

function writeFormatInfo(matrix: boolean[][], maskPattern: number): void {
  const size = matrix.length;
  const format = computeFormatBitsEccL(maskPattern);
  const getBit = (i: number) => ((format >>> i) & 1) === 1;

  // Around top-left
  for (let i = 0; i <= 5; i += 1) matrix[8][i] = getBit(14 - i);
  matrix[8][7] = getBit(8);
  matrix[8][8] = getBit(7);
  matrix[7][8] = getBit(6);
  for (let i = 0; i <= 5; i += 1) matrix[5 - i][8] = getBit(5 - i);

  // Top-right and bottom-left
  for (let i = 0; i < 8; i += 1) matrix[8][size - 1 - i] = getBit(i);
  for (let i = 0; i < 7; i += 1) matrix[size - 1 - i][8] = getBit(14 - i);
}

function evaluatePenalty(matrix: boolean[][]): number {
  const n = matrix.length;
  let penalty = 0;

  // Rule 1: 5+ consecutive same color in row or col
  for (let r = 0; r < n; r += 1) {
    let runColor = matrix[r][0];
    let runLen = 1;
    for (let c = 1; c < n; c += 1) {
      if (matrix[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = matrix[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < n; c += 1) {
    let runColor = matrix[0][c];
    let runLen = 1;
    for (let r = 1; r < n; r += 1) {
      if (matrix[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = matrix[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < n - 1; r += 1) {
    for (let c = 0; c < n - 1; c += 1) {
      const v = matrix[r][c];
      if (v === matrix[r][c + 1] && v === matrix[r + 1][c] && v === matrix[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 4: dark ratio balance
  let darkCount = 0;
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (matrix[r][c]) darkCount += 1;
    }
  }
  const pct = (darkCount * 100) / (n * n);
  const k = Math.floor(Math.abs(pct - 50) / 5);
  penalty += k * 10;

  return penalty;
}

function maskBit(mask: number, r: number, c: number): boolean {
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
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

export function generateQrCode(payload: string): QrMatrixResult {
  const bytes = new TextEncoder().encode(payload);
  const version = chooseVersion(bytes.length);
  const size = 17 + version * 4;
  const dataCodewords = encodeDataCodewords(bytes, version);
  const bits = buildFinalBitStream(dataCodewords, version);

  const template = createMatrix(size);
  placeFinderAndSeparators(template, 0, 0);
  placeFinderAndSeparators(template, 0, size - 7);
  placeFinderAndSeparators(template, size - 7, 0);

  const alignPositions = ALIGNMENT_LOCATIONS[version] || [];
  for (const r of alignPositions) {
    for (const c of alignPositions) {
      placeAlignment(template, r, c);
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    const val = i % 2 === 0;
    if (template[6][i] === null) template[6][i] = val;
    if (template[i][6] === null) template[i][6] = val;
  }

  // Dark module
  template[4 * version + 9][8] = true;

  // Reserve format info cells with temporary false
  const isReserved = template.map((row) => row.map((cell) => cell !== null));
  for (let i = 0; i < 9; i += 1) {
    isReserved[8][i] = true;
    isReserved[i][8] = true;
  }
  for (let i = size - 8; i < size; i += 1) {
    isReserved[8][i] = true;
  }
  for (let i = size - 7; i < size; i += 1) {
    isReserved[i][8] = true;
  }

  let bestMatrix: boolean[][] | null = null;
  let bestPenalty = Number.POSITIVE_INFINITY;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate: boolean[][] = template.map((row) => row.map((cell) => Boolean(cell)));
    let bitIdx = 0;
    let upward = true;

    for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
      if (rightCol === 6) rightCol -= 1;
      for (let step = 0; step < size; step += 1) {
        const r = upward ? size - 1 - step : step;
        for (const c of [rightCol, rightCol - 1]) {
          if (isReserved[r][c]) continue;
          const bit = bitIdx < bits.length ? bits[bitIdx] === 1 : false;
          bitIdx += 1;
          candidate[r][c] = maskBit(mask, r, c) ? !bit : bit;
        }
      }
      upward = !upward;
    }

    writeFormatInfo(candidate, mask);
    const penalty = evaluatePenalty(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMatrix = candidate;
    }
  }

  const modules = bestMatrix!;
  const quiet = 2;
  const viewSize = size + quiet * 2;
  const rects: string[] = [];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r][c]) {
        rects.push(`<rect x="${c + quiet}" y="${r + quiet}" width="1" height="1"/>`);
      }
    }
  }

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges">` +
    `<rect width="${viewSize}" height="${viewSize}" fill="#ffffff"/>` +
    `<g fill="#111827">${rects.join('')}</g>` +
    `</svg>`;

  return {
    version,
    size,
    modules,
    svg,
  };
}
