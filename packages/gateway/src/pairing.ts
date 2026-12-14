import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  TELEGRAM_PRIVACY_NOTICE_TEXT,
  TelegramPairedDeviceSchema,
  TelegramPairingTokenPayloadSchema,
  type TelegramPairedDevice,
  type TelegramPairingTokenPayload,
  type VaultResolver,
} from "@anvikta-labs/karta-shared";
import { TELEGRAM_PRIVACY_NOTICE } from "./session-manager.js";

// ============================================================================
// Constants & Notices (§5.5)
// ============================================================================

export const TELEGRAM_BOT_TOKEN_VAULT_KEY = "telegram_bot_token" as const;
export const TELEGRAM_BOT_API_TARGET = "api.telegram.org" as const;
export const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000;
export const PAIRING_TOKEN_PREFIX = "pair_" as const;

export const UNPAIRED_USER_REJECTION_HINGLISH =
  "Yeh Karta device aapke Telegram account se paired nahi hai. Kripya PC par Karta app ya 'karta telegram pair' se QR scan karke pair karein." as const;

export const PAIRING_EXPIRED_OR_INVALID_HINGLISH =
  "Yeh pairing code invalid ya expire ho chuka hai. Kripya PC par naya pairing QR code generate karein." as const;

export function formatPairingSuccessHinglish(label?: string): string {
  const who = label?.trim() ? ` (${label.trim()})` : "";
  return [
    `Telegram pairing safal rahi${who}! Ab aap yahan se Karta ko commands bhej sakte hain.`,
    "",
    `Privacy notice: ${TELEGRAM_PRIVACY_NOTICE}`,
    "Screenshot replies band karne ke liye '/screenshots off' aur turant rokne ke liye '/stop' bhejein.",
  ].join("\n");
}

// ============================================================================
// Types
// ============================================================================

export interface QrCodeRender {
  /** QR version (1–10) used to encode the payload. */
  version: number;
  /** Width/height in modules (excluding quiet zone). */
  size: number;
  /** Square boolean matrix where `true` = dark module, `false` = light module. */
  matrix: boolean[][];
  /** Compact standalone SVG with white quiet zone (ready for Tauri UI). */
  svg: string;
  /** Compact UTF-8 half-block terminal ASCII QR matrix (ready for CLI). */
  ascii: string;
}

export interface TelegramPairingChallenge {
  /** Raw cryptographic 128-bit hex token (32 chars). */
  token: string;
  /** Full Telegram `/start` payload (`pair_<token>`). */
  pairingCode: string;
  /** Deep-link URL (`https://t.me/<bot>?start=pair_<token>`). */
  deepLink: string;
  /** Telegram command fallback (`/start pair_<token>`). */
  startCommand: string;
  /** Sanitized Telegram bot username (without leading `@`). */
  botUsername: string;
  /** ISO timestamp when challenge was created. */
  createdAt: string;
  /** ISO timestamp when challenge expires. */
  expiresAt: string;
  /** Challenge TTL in whole seconds (matches `TelegramPairingTokenPayload`). */
  ttlSeconds: number;
  /** Compact QR SVG encoding `deepLink`. */
  qrSvg: string;
  /** Compact terminal QR string encoding `deepLink`. */
  qrAscii: string;
  /** Raw QR boolean matrix (for custom renderers/tests). */
  qrMatrix: boolean[][];
  /** Plain §5.5 Telegram privacy notice shown on every pairing screen. */
  privacyNotice: string;
}

export interface PairedTelegramUser {
  /** Normalized Telegram numeric user ID as string. */
  telegramUserId: string;
  /** Normalized Telegram chat ID as string. */
  chatId: string;
  /** Optional Telegram username (without `@`). */
  username?: string;
  /** Optional Telegram display first name. */
  firstName?: string;
  /** Human-friendly label for this device/user. */
  label?: string;
  /** ISO timestamp when paired. */
  pairedAt: string;
  /** ISO timestamp of last authorized interaction. */
  lastSeenAt?: string;
  /** Whether redacted screenshot replies (including numbered-mark screenshots) are enabled. */
  screenshotRepliesEnabled: boolean;
}

export interface PairingRedemptionInput {
  /** Either `pair_<token>`, `/start pair_<token>`, or raw `<token>`. */
  payload: string;
  telegramUserId: string | number;
  chatId: string | number;
  username?: string;
  firstName?: string;
  label?: string;
  screenshotRepliesEnabled?: boolean;
}

export type PairingRedemptionResult =
  | {
      ok: true;
      user: PairedTelegramUser;
      privacyNotice: string;
      messageHinglish: string;
    }
  | {
      ok: false;
      reason: "invalid_format" | "not_found" | "expired" | "already_used";
      messageHinglish: string;
      privacyNotice: string;
    };

export type TelegramAuthorizationResult =
  | {
      allowed: true;
      user: PairedTelegramUser;
    }
  | {
      allowed: false;
      rejectionMessage: string;
    };

export interface TelegramPairingManagerOptions {
  /** Optional JSON file path for persisting paired users (NEVER stores bot token!). */
  storePath?: string;
  /** Default challenge TTL in ms (default: 5 minutes). */
  defaultTtlMs?: number;
  /** Default `screenshotRepliesEnabled` value for newly paired users (default: `true`). */
  defaultScreenshotRepliesEnabled?: boolean;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
}

interface PersistedPairedUsersFile {
  version: 1;
  privacyNotice: string;
  updatedAt: string;
  pairedUsers: PairedTelegramUser[];
}

interface ActiveChallengeRecord {
  challenge: TelegramPairingChallenge;
  tokenBytes: Buffer;
  expiresAtMs: number;
  used: boolean;
}

// ============================================================================
// Pure-TypeScript ISO/IEC 18004 QR Code Encoder (Byte Mode, ECC Level M, V1–V10)
// ============================================================================

interface QrVersionSpecM {
  version: number;
  size: number;
  /** [blockCount, dataCodewordsPerBlock, ecCodewordsPerBlock] groups */
  groups: ReadonlyArray<readonly [number, number, number]>;
  alignmentCenters: readonly number[];
  /** Maximum byte payload capacity in Byte mode */
  maxBytes: number;
}

/**
 * Exact ISO/IEC 18004 Table 9 & Table E.1 parameters for Error Correction Level M,
 * Versions 1–10 (supports up to 213 UTF-8 bytes — plenty for Telegram deep-links).
 */
const QR_LEVEL_M_SPECS: readonly QrVersionSpecM[] = [
  { version: 1, size: 21, groups: [[1, 16, 10]], alignmentCenters: [], maxBytes: 14 },
  { version: 2, size: 25, groups: [[1, 28, 16]], alignmentCenters: [6, 18], maxBytes: 26 },
  { version: 3, size: 29, groups: [[1, 44, 26]], alignmentCenters: [6, 22], maxBytes: 42 },
  { version: 4, size: 33, groups: [[2, 32, 18]], alignmentCenters: [6, 26], maxBytes: 62 },
  { version: 5, size: 37, groups: [[2, 43, 24]], alignmentCenters: [6, 30], maxBytes: 84 },
  { version: 6, size: 41, groups: [[4, 27, 16]], alignmentCenters: [6, 34], maxBytes: 106 },
  { version: 7, size: 45, groups: [[4, 31, 18]], alignmentCenters: [6, 22, 38], maxBytes: 122 },
  {
    version: 8,
    size: 49,
    groups: [
      [2, 38, 22],
      [2, 39, 22],
    ],
    alignmentCenters: [6, 24, 42],
    maxBytes: 152,
  },
  {
    version: 9,
    size: 53,
    groups: [
      [3, 36, 22],
      [2, 37, 22],
    ],
    alignmentCenters: [6, 26, 46],
    maxBytes: 180,
  },
  {
    version: 10,
    size: 57,
    groups: [
      [4, 43, 26],
      [1, 44, 26],
    ],
    alignmentCenters: [6, 28, 50],
    maxBytes: 213,
  },
];

// GF(256) lookup tables with primitive polynomial 0x11D (x^8 + x^4 + x^3 + x^2 + 1)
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
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly: Uint8Array = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j += 1) {
      next[j]! ^= poly[j]!;
      next[j + 1]! ^= gfMul(poly[j]!, factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i]! ^ rem[0]!;
    for (let j = 0; j < ecCount - 1; j += 1) {
      rem[j] = rem[j + 1]!;
    }
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j]! ^= gfMul(gen[j + 1]!, factor);
      }
    }
  }
  return rem;
}

function computeFormatBitsLevelM(maskPattern: number): number {
  // Level M indicator = 00 (0), maskPattern = 0..7
  const data = ((0b00 << 3) | (maskPattern & 0x7)) & 0x1f;
  let rem = data << 10;
  for (let bit = 14; bit >= 10; bit -= 1) {
    if ((rem >>> bit) & 1) {
      rem ^= 0x537 << (bit - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version << 12;
  for (let bit = 17; bit >= 12; bit -= 1) {
    if ((rem >>> bit) & 1) {
      rem ^= 0x1f25 << (bit - 12);
    }
  }
  return (version << 12) | rem;
}

function buildQrCodewords(payloadBytes: Uint8Array, spec: QrVersionSpecM): Uint8Array {
  let totalDataCodewords = 0;
  for (const [count, dataCw] of spec.groups) {
    totalDataCodewords += count * dataCw;
  }

  const bits: number[] = [];
  const pushBits = (val: number, length: number) => {
    for (let i = length - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };

  // Byte mode indicator (0100)
  pushBits(0b0100, 4);
  // Character count indicator (8 bits for V1-V9, 16 bits for V10)
  const countBits = spec.version <= 9 ? 8 : 16;
  pushBits(payloadBytes.length, countBits);
  for (const byte of payloadBytes) {
    pushBits(byte, 8);
  }

  const capacityBits = totalDataCodewords * 8;
  // Terminator (up to 4 zero bits)
  const terminatorLen = Math.min(4, capacityBits - bits.length);
  pushBits(0, terminatorLen);
  // Pad to byte boundary
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const dataStream = new Uint8Array(totalDataCodewords);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) {
      b = (b << 1) | bits[i + j]!;
    }
    dataStream[byteIdx] = b;
    byteIdx += 1;
  }

  // Alternating pad bytes 0xEC, 0x11
  const padBytes = [0xec, 0x11] as const;
  let padToggle = 0;
  while (byteIdx < totalDataCodewords) {
    dataStream[byteIdx] = padBytes[padToggle]!;
    padToggle ^= 1;
    byteIdx += 1;
  }

  // Split into RS blocks and compute EC codewords
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  let maxDataLen = 0;
  let ecLen = 0;

  for (const [blockCount, dataCw, ecCw] of spec.groups) {
    ecLen = ecCw;
    if (dataCw > maxDataLen) maxDataLen = dataCw;
    for (let b = 0; b < blockCount; b += 1) {
      const slice = dataStream.subarray(offset, offset + dataCw);
      offset += dataCw;
      dataBlocks.push(slice);
      ecBlocks.push(rsComputeRemainder(slice, ecCw));
    }
  }

  // Interleave data codewords, then EC codewords
  const interleaved: number[] = [];
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) {
        interleaved.push(block[i]!);
      }
    }
  }
  for (let i = 0; i < ecLen; i += 1) {
    for (const block of ecBlocks) {
      interleaved.push(block[i]!);
    }
  }

  return new Uint8Array(interleaved);
}

function maskCondition(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function placeFormatInfo(matrix: boolean[][], size: number, formatBits: number): void {
  const bitAt = (pos: number): boolean => ((formatBits >>> pos) & 1) === 1;

  // Copy 1 around top-left finder
  const topLeftCoords: ReadonlyArray<readonly [number, number]> = [
    [8, 0],
    [8, 1],
    [8, 2],
    [8, 3],
    [8, 4],
    [8, 5],
    [8, 7],
    [8, 8],
    [7, 8],
    [5, 8],
    [4, 8],
    [3, 8],
    [2, 8],
    [1, 8],
    [0, 8],
  ];
  for (let i = 0; i < 15; i += 1) {
    const [r, c] = topLeftCoords[i]!;
    matrix[r]![c] = bitAt(14 - i);
  }

  // Copy 2 along bottom-left & top-right
  for (let i = 0; i < 7; i += 1) {
    matrix[size - 1 - i]![8] = bitAt(14 - i);
  }
  for (let i = 0; i < 8; i += 1) {
    matrix[8]![size - 8 + i] = bitAt(7 - i);
  }
}

function computeRunPenalty(
  size: number,
  readCell: (primary: number, secondary: number) => boolean,
): number {
  let penalty = 0;
  for (let i = 0; i < size; i += 1) {
    let runColor = readCell(i, 0);
    let runLen = 1;
    for (let j = 1; j < size; j += 1) {
      const v = readCell(i, j);
      if (v === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = v;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  return penalty;
}

function computePenaltyScore(matrix: boolean[][]): number {
  const size = matrix.length;
  let penalty =
    computeRunPenalty(size, (r, c) => matrix[r]![c]!) +
    computeRunPenalty(size, (c, r) => matrix[r]![c]!);

  // 2x2 blocks of same color
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = matrix[r]![c]!;
      if (
        v === matrix[r]![c + 1] &&
        v === matrix[r + 1]![c] &&
        v === matrix[r + 1]![c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns with 4 light modules on either side
  const isPattern = (arr: boolean[], start: number): boolean => {
    // 10111010000 or 00001011101
    const p1 =
      arr[start] === true &&
      arr[start + 1] === false &&
      arr[start + 2] === true &&
      arr[start + 3] === true &&
      arr[start + 4] === true &&
      arr[start + 5] === false &&
      arr[start + 6] === true &&
      arr[start + 7] === false &&
      arr[start + 8] === false &&
      arr[start + 9] === false &&
      arr[start + 10] === false;
    if (p1) return true;
    return (
      arr[start] === false &&
      arr[start + 1] === false &&
      arr[start + 2] === false &&
      arr[start + 3] === false &&
      arr[start + 4] === true &&
      arr[start + 5] === false &&
      arr[start + 6] === true &&
      arr[start + 7] === true &&
      arr[start + 8] === true &&
      arr[start + 9] === false &&
      arr[start + 10] === true
    );
  };
  for (let r = 0; r < size; r += 1) {
    const row = matrix[r]!;
    for (let c = 0; c <= size - 11; c += 1) {
      if (isPattern(row, c)) penalty += 40;
    }
  }
  const colBuf = new Array<boolean>(size);
  for (let c = 0; c < size; c += 1) {
    for (let r = 0; r < size; r += 1) colBuf[r] = matrix[r]![c]!;
    for (let r = 0; r <= size - 11; r += 1) {
      if (isPattern(colBuf, r)) penalty += 40;
    }
  }

  // Rule 4: dark module ratio balance
  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (matrix[r]![c]) darkCount += 1;
    }
  }
  const ratioPct = (darkCount * 100) / (size * size);
  const deviation = Math.floor(Math.abs(ratioPct - 50) / 5);
  penalty += deviation * 10;

  return penalty;
}

/**
 * Renders a compact standalone SVG from a QR boolean matrix with a 4-module quiet zone.
 */
export function renderQrSvg(
  matrix: readonly (readonly boolean[])[],
  quietZone = 4,
): string {
  const size = matrix.length;
  const total = size + quietZone * 2;
  const pathParts: string[] = [];

  for (let r = 0; r < size; r += 1) {
    const row = matrix[r]!;
    let c = 0;
    while (c < size) {
      if (!row[c]) {
        c += 1;
        continue;
      }
      const start = c;
      while (c < size && row[c]) {
        c += 1;
      }
      const runWidth = c - start;
      pathParts.push(`M${start + quietZone},${r + quietZone}h${runWidth}v1h-${runWidth}z`);
    }
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="Telegram pairing QR code">`,
    `<rect width="${total}" height="${total}" fill="#ffffff"/>`,
    `<path fill="#000000" d="${pathParts.join("")}"/>`,
    "</svg>",
  ].join("");
}

/**
 * Renders a compact UTF-8 half-block terminal QR string (`█`, `▀`, `▄`, ` `)
 * suitable for Windows Terminal / PowerShell CLI display.
 */
export function renderQrAscii(
  matrix: readonly (readonly boolean[])[],
  quietZone = 2,
): string {
  const size = matrix.length;
  const total = size + quietZone * 2;
  const isDark = (r: number, c: number): boolean => {
    const mr = r - quietZone;
    const mc = c - quietZone;
    if (mr < 0 || mc < 0 || mr >= size || mc >= size) return false;
    return Boolean(matrix[mr]?.[mc]);
  };

  const lines: string[] = [];
  // Inverted foreground/background assumption: dark module = space on light OR block on dark.
  // Use crisp light-quiet-zone framing with standard dark='██'/half-blocks:
  // Top & bottom pair using Unicode half-blocks (black module = filled block).
  for (let r = 0; r < total; r += 2) {
    let line = "";
    for (let c = 0; c < total; c += 1) {
      const top = isDark(r, c);
      const bottom = r + 1 < total ? isDark(r + 1, c) : false;
      if (top && bottom) {
        line += "█";
      } else if (top) {
        line += "▀";
      } else if (bottom) {
        line += "▄";
      } else {
        line += " ";
      }
    }
    lines.push(line);
  }
  return lines.join("\n");
}

/**
 * Encodes an arbitrary UTF-8 string (up to 213 bytes) into a real, scannable
 * ISO/IEC 18004 QR Code (Byte mode, ECC Level M, Versions 1–10).
 */
export function generateQrCode(payload: string): QrCodeRender {
  const bytes = Buffer.from(payload, "utf8");
  if (bytes.length === 0) {
    throw new Error("QR payload must not be empty.");
  }

  const spec = QR_LEVEL_M_SPECS.find((s) => bytes.length <= s.maxBytes);
  if (!spec) {
    throw new Error(
      `QR payload length (${bytes.length} bytes) exceeds supported maximum (${QR_LEVEL_M_SPECS[QR_LEVEL_M_SPECS.length - 1]!.maxBytes} bytes).`,
    );
  }

  const size = spec.size;
  const baseMatrix: boolean[][] = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false),
  );
  const isFunction: boolean[][] = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false),
  );

  const setFunction = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    baseMatrix[r]![c] = dark;
    isFunction[r]![c] = true;
  };

  // Finder patterns (7x7) + 1-module white separator
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const isDark =
          inOuter &&
          (dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFunction(r, c, isDark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns (row 6 and col 6)
  for (let i = 8; i < size - 8; i += 1) {
    const dark = i % 2 === 0;
    setFunction(6, i, dark);
    setFunction(i, 6, dark);
  }

  // Alignment patterns (5x5)
  const centers = spec.alignmentCenters;
  for (const cr of centers) {
    for (const cc of centers) {
      // Skip positions overlapping the 3 finder patterns
      if (isFunction[cr]![cc]) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunction(cr + dr, cc + dc, dist === 0 || dist === 2);
        }
      }
    }
  }

  // Reserve format information modules + fixed dark module
  for (let i = 0; i <= 8; i += 1) {
    if (!isFunction[8]![i]) setFunction(8, i, false);
    if (!isFunction[i]![8]) setFunction(i, 8, false);
  }
  for (let i = size - 8; i < size; i += 1) {
    if (!isFunction[8]![i]) setFunction(8, i, false);
    if (!isFunction[i]![8]) setFunction(i, 8, false);
  }
  setFunction(size - 8, 8, true);

  // Version information blocks (V7+)
  if (spec.version >= 7) {
    const vBits = computeVersionBits(spec.version);
    for (let i = 0; i < 18; i += 1) {
      const dark = ((vBits >>> i) & 1) === 1;
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      setFunction(r, c, dark);
      setFunction(c, r, dark);
    }
  }

  // Place data + EC codewords in zigzag order
  const codewords = buildQrCodewords(bytes, spec);
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // Skip vertical timing column
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let colOffset = 0; colOffset < 2; colOffset += 1) {
        const c = right - colOffset;
        if (isFunction[r]![c]) continue;
        let bit = false;
        if (bitIndex < totalBits) {
          const byte = codewords[bitIndex >>> 3]!;
          bit = ((byte >>> (7 - (bitIndex & 7))) & 1) === 1;
          bitIndex += 1;
        }
        baseMatrix[r]![c] = bit;
      }
    }
    upward = !upward;
  }

  // Evaluate all 8 mask patterns and pick lowest penalty
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestMatrix: boolean[][] = baseMatrix;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate: boolean[][] = Array.from({ length: size }, (_, r) =>
      Array.from({ length: size }, (_, c) => {
        const val = baseMatrix[r]![c]!;
        if (isFunction[r]![c]) return val;
        return maskCondition(mask, r, c) ? !val : val;
      }),
    );
    placeFormatInfo(candidate, size, computeFormatBitsLevelM(mask));
    const penalty = computePenaltyScore(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMatrix = candidate;
    }
  }

  return {
    version: spec.version,
    size,
    matrix: bestMatrix,
    svg: renderQrSvg(bestMatrix),
    ascii: renderQrAscii(bestMatrix),
  };
}

// ============================================================================
// Vault-Only Telegram Bot Token Helpers (§5.5)
// ============================================================================

function sanitizeTokenFromMessage(message: string, token?: string): string {
  if (!token) return message;
  return message.split(token).join("[vault:telegram_bot_token]");
}

/**
 * Masks a Telegram bot token for safe logging/UI status display.
 * Never reveals the full secret portion.
 */
export function maskTelegramBotToken(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length <= 8) return "****";
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

/**
 * Stores the Telegram bot token strictly inside the configured `VaultResolver`
 * (Windows Credential Manager / DPAPI via `setApiKey`). NEVER writes plaintext to disk.
 */
export async function storeTelegramBotToken(
  vault: VaultResolver,
  botToken: string,
  vaultKey: string = TELEGRAM_BOT_TOKEN_VAULT_KEY,
): Promise<{ vaultKey: string; masked: string }> {
  const cleanToken = botToken.trim();
  if (!cleanToken) {
    throw new Error("Telegram bot token must not be empty.");
  }
  if (!/^\d{5,}:[A-Za-z0-9_-]{16,}$/.test(cleanToken)) {
    throw new Error(
      "Invalid Telegram bot token format. Expected '<bot_id>:<secret>' from @BotFather.",
    );
  }
  if (typeof vault.setApiKey !== "function") {
    throw new Error(
      "Configured VaultResolver does not support setApiKey(); refusing to store Telegram bot token outside the vault.",
    );
  }
  try {
    await vault.setApiKey(vaultKey, cleanToken);
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to store Telegram bot token in vault: ${sanitizeTokenFromMessage(raw, cleanToken)}`,
    );
  }
  return {
    vaultKey,
    masked: maskTelegramBotToken(cleanToken),
  };
}

/**
 * Reads the Telegram bot token strictly from the configured `VaultResolver`.
 * Tries `vault.getApiKey(key)` first, then falls back to domain-bound
 * `vault.resolveForTarget(key, "api.telegram.org")`.
 */
export async function readTelegramBotToken(
  vault: VaultResolver,
  vaultKey: string = TELEGRAM_BOT_TOKEN_VAULT_KEY,
): Promise<string | null> {
  if (typeof vault.getApiKey === "function") {
    const apiKey = await vault.getApiKey(vaultKey);
    if (typeof apiKey === "string" && apiKey.trim().length > 0) {
      return apiKey.trim();
    }
  }

  if (typeof vault.resolveForTarget === "function") {
    const resolved = await vault.resolveForTarget(
      vaultKey,
      TELEGRAM_BOT_API_TARGET,
    );
    if (resolved.allowed && typeof resolved.value === "string" && resolved.value.trim().length > 0) {
      return resolved.value.trim();
    }
  }

  return null;
}

/**
 * Deletes the Telegram bot token from the vault.
 */
export async function deleteTelegramBotToken(
  vault: VaultResolver,
  vaultKey: string = TELEGRAM_BOT_TOKEN_VAULT_KEY,
): Promise<boolean> {
  if (typeof vault.deleteApiKey !== "function") {
    return false;
  }
  return Boolean(await vault.deleteApiKey(vaultKey));
}

/**
 * Checks whether a Telegram bot token is present in the vault without returning the token value.
 */
export async function hasTelegramBotToken(
  vault: VaultResolver,
  vaultKey: string = TELEGRAM_BOT_TOKEN_VAULT_KEY,
): Promise<boolean> {
  if (typeof vault.hasKey === "function") {
    const present = await vault.hasKey(vaultKey);
    if (present) return true;
  }
  const token = await readTelegramBotToken(vault, vaultKey);
  return token !== null;
}

// ============================================================================
// Pairing Challenge & Paired-User Store (§5.5)
// ============================================================================

function normalizeId(value: string | number, field: string): string {
  const normalized = String(value).trim();
  if (!normalized) {
    throw new Error(`${field} must be a non-empty Telegram identifier.`);
  }
  return normalized;
}

function sanitizeBotUsername(botUsername: string): string {
  const cleaned = botUsername.trim().replace(/^@+/, "");
  if (!cleaned || !/^[A-Za-z0-9_]{3,64}$/.test(cleaned)) {
    throw new Error(
      `Invalid Telegram bot username "${botUsername}". Expected 3-64 alphanumeric/underscore characters.`,
    );
  }
  return cleaned;
}

/**
 * Extracts the raw hex token from `/start pair_<token>`, `pair_<token>`, or `<token>`.
 */
export function extractPairingToken(rawPayload: string): string | null {
  let text = rawPayload.trim();
  if (!text) return null;

  // Strip leading `/start` or `/start@botname`
  const startMatch = /^\/start(?:@[A-Za-z0-9_]+)?\s+(.+)$/i.exec(text);
  if (startMatch && startMatch[1]) {
    text = startMatch[1].trim();
  }

  if (text.startsWith(PAIRING_TOKEN_PREFIX)) {
    text = text.slice(PAIRING_TOKEN_PREFIX.length).trim();
  }

  // Must be a 32-char lowercase hex token (16 random bytes)
  if (!/^[a-f0-9]{32}$/i.test(text)) {
    return null;
  }
  return text.toLowerCase();
}

/**
 * Manages cryptographic single-use Telegram pairing challenges, QR generation,
 * paired user persistence, and strict paired-only access control (§5.5).
 *
 * Security invariants:
 * - Bot tokens are NEVER stored in the pairing JSON store (vault-only via `VaultResolver`).
 * - Challenges use 128 bits of CSPRNG entropy (`randomBytes(16)`), expire after TTL,
 *   are compared in constant time, and are strictly single-use.
 * - Unpaired Telegram user IDs are always rejected without leaking internal state.
 */
export class TelegramPairingManager {
  private readonly storePath?: string;
  private readonly defaultTtlMs: number;
  private readonly defaultScreenshotRepliesEnabled: boolean;
  private readonly now: () => number;

  private readonly pairedUsers = new Map<string, PairedTelegramUser>();
  private readonly challenges = new Map<string, ActiveChallengeRecord>();

  constructor(options: TelegramPairingManagerOptions = {}) {
    this.storePath = options.storePath;
    this.defaultTtlMs = Math.max(5_000, options.defaultTtlMs ?? DEFAULT_PAIRING_TTL_MS);
    this.defaultScreenshotRepliesEnabled =
      options.defaultScreenshotRepliesEnabled ?? true;
    this.now = options.now ?? (() => Date.now());

    if (this.storePath) {
      this.loadFromDisk();
    }
  }

  /**
   * Always returns the plain §5.5 Telegram privacy notice.
   */
  getPrivacyNotice(): string {
    return TELEGRAM_PRIVACY_NOTICE;
  }

  /**
   * Generates a fresh cryptographic single-use time-limited pairing challenge
   * together with deep-link URL and real scannable QR SVG + terminal ASCII art.
   */
  createPairingChallenge(options: {
    botUsername: string;
    ttlMs?: number;
    ttlSeconds?: number;
  }): TelegramPairingChallenge {
    this.pruneExpiredChallenges();

    const botUsername = sanitizeBotUsername(options.botUsername);
    const requestedTtlMs =
      options.ttlMs ??
      (options.ttlSeconds !== undefined ? options.ttlSeconds * 1000 : undefined);
    const ttlMs = Math.max(5_000, requestedTtlMs ?? this.defaultTtlMs);
    const createdMs = this.now();
    const expiresAtMs = createdMs + ttlMs;

    const tokenBytes = randomBytes(16);
    const token = tokenBytes.toString("hex");
    const pairingCode = `${PAIRING_TOKEN_PREFIX}${token}`;
    const deepLink = `https://t.me/${botUsername}?start=${pairingCode}`;
    const startCommand = `/start ${pairingCode}`;
    const qr = generateQrCode(deepLink);

    const challenge: TelegramPairingChallenge = {
      token,
      pairingCode,
      deepLink,
      startCommand,
      botUsername,
      createdAt: new Date(createdMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      ttlSeconds: Math.max(1, Math.round(ttlMs / 1000)),
      qrSvg: qr.svg,
      qrAscii: qr.ascii,
      qrMatrix: qr.matrix,
      privacyNotice: TELEGRAM_PRIVACY_NOTICE_TEXT,
    };

    this.challenges.set(token, {
      challenge,
      tokenBytes,
      expiresAtMs,
      used: false,
    });

    return challenge;
  }

  /**
   * Converts a `TelegramPairingChallenge` to the shared RPC `TelegramPairingTokenPayload`.
   */
  toPairingTokenPayload(
    challenge: TelegramPairingChallenge,
  ): TelegramPairingTokenPayload {
    return TelegramPairingTokenPayloadSchema.parse({
      token: challenge.token,
      botUsername: challenge.botUsername,
      deepLink: challenge.deepLink,
      startCommand: challenge.startCommand,
      qrSvg: challenge.qrSvg,
      qrAscii: challenge.qrAscii,
      createdAt: challenge.createdAt,
      expiresAt: challenge.expiresAt,
      ttlSeconds: challenge.ttlSeconds,
      privacyNotice: challenge.privacyNotice,
    });
  }

  /**
   * Returns the most recent active (unused, unexpired) pairing challenge payload, if any.
   */
  getActivePairingPayload(): TelegramPairingTokenPayload | null {
    this.pruneExpiredChallenges();
    const nowMs = this.now();
    let latest: ActiveChallengeRecord | undefined;
    for (const record of this.challenges.values()) {
      if (record.used || nowMs > record.expiresAtMs) continue;
      if (!latest || record.expiresAtMs >= latest.expiresAtMs) {
        latest = record;
      }
    }
    return latest ? this.toPairingTokenPayload(latest.challenge) : null;
  }

  /**
   * Redeems a single-use pairing token from Telegram `/start pair_<token>`.
   * Enforces constant-time token comparison, TTL expiration, and single-use consumption.
   */
  redeemPairingChallenge(
    input: PairingRedemptionInput,
  ): PairingRedemptionResult {
    const extracted = extractPairingToken(input.payload);
    if (!extracted) {
      return {
        ok: false,
        reason: "invalid_format",
        messageHinglish: PAIRING_EXPIRED_OR_INVALID_HINGLISH,
        privacyNotice: TELEGRAM_PRIVACY_NOTICE,
      };
    }

    const candidateBytes = Buffer.from(extracted, "hex");
    let matchedRecord: ActiveChallengeRecord | undefined;

    for (const record of this.challenges.values()) {
      if (
        record.tokenBytes.length === candidateBytes.length &&
        timingSafeEqual(record.tokenBytes, candidateBytes)
      ) {
        matchedRecord = record;
        break;
      }
    }

    if (!matchedRecord) {
      return {
        ok: false,
        reason: "not_found",
        messageHinglish: PAIRING_EXPIRED_OR_INVALID_HINGLISH,
        privacyNotice: TELEGRAM_PRIVACY_NOTICE,
      };
    }

    if (matchedRecord.used) {
      return {
        ok: false,
        reason: "already_used",
        messageHinglish: PAIRING_EXPIRED_OR_INVALID_HINGLISH,
        privacyNotice: TELEGRAM_PRIVACY_NOTICE,
      };
    }

    const nowMs = this.now();
    if (nowMs > matchedRecord.expiresAtMs) {
      matchedRecord.used = true;
      return {
        ok: false,
        reason: "expired",
        messageHinglish: PAIRING_EXPIRED_OR_INVALID_HINGLISH,
        privacyNotice: TELEGRAM_PRIVACY_NOTICE,
      };
    }

    // Consume single-use challenge immediately before updating state.
    matchedRecord.used = true;

    const telegramUserId = normalizeId(input.telegramUserId, "telegramUserId");
    const chatId = normalizeId(input.chatId, "chatId");
    const nowIso = new Date(nowMs).toISOString();
    const existing = this.pairedUsers.get(telegramUserId);

    const user: PairedTelegramUser = {
      telegramUserId,
      chatId,
      username: input.username?.trim().replace(/^@+/, "") || existing?.username,
      firstName: input.firstName?.trim() || existing?.firstName,
      label:
        input.label?.trim() ||
        existing?.label ||
        input.firstName?.trim() ||
        (input.username ? `@${input.username.trim().replace(/^@+/, "")}` : undefined),
      pairedAt: existing?.pairedAt ?? nowIso,
      lastSeenAt: nowIso,
      screenshotRepliesEnabled:
        input.screenshotRepliesEnabled ??
        existing?.screenshotRepliesEnabled ??
        this.defaultScreenshotRepliesEnabled,
    };

    this.pairedUsers.set(telegramUserId, user);
    this.saveToDisk();

    return {
      ok: true,
      user: { ...user },
      privacyNotice: TELEGRAM_PRIVACY_NOTICE,
      messageHinglish: formatPairingSuccessHinglish(user.label),
    };
  }

  /**
   * Authorizes a Telegram user ID per §5.5 (strictly paired-only).
   */
  authorizeUser(telegramUserId: string | number): TelegramAuthorizationResult {
    const id = String(telegramUserId).trim();
    if (!id) {
      return {
        allowed: false,
        rejectionMessage: UNPAIRED_USER_REJECTION_HINGLISH,
      };
    }
    const user = this.pairedUsers.get(id);
    if (!user) {
      return {
        allowed: false,
        rejectionMessage: UNPAIRED_USER_REJECTION_HINGLISH,
      };
    }
    user.lastSeenAt = new Date(this.now()).toISOString();
    return {
      allowed: true,
      user: { ...user },
    };
  }

  isPairedUser(telegramUserId: string | number): boolean {
    return this.pairedUsers.has(String(telegramUserId).trim());
  }

  getPairedUser(telegramUserId: string | number): PairedTelegramUser | undefined {
    const user = this.pairedUsers.get(String(telegramUserId).trim());
    return user ? { ...user } : undefined;
  }

  listPairedUsers(): PairedTelegramUser[] {
    return Array.from(this.pairedUsers.values()).map((u) => ({ ...u }));
  }

  /**
   * Returns paired users formatted as shared RPC `TelegramPairedDevice[]`.
   */
  listPairedDevices(): TelegramPairedDevice[] {
    return Array.from(this.pairedUsers.values()).map((u) =>
      TelegramPairedDeviceSchema.parse({
        telegramUserId: u.telegramUserId,
        chatId: u.chatId,
        pairedAt: u.pairedAt,
        screenshotRepliesEnabled: u.screenshotRepliesEnabled,
        ...(u.label ? { label: u.label } : {}),
        ...(u.username ? { username: u.username } : {}),
      }),
    );
  }

  /**
   * Registers/restores an already-paired user directly (e.g. from daemon config).
   */
  upsertPairedUser(
    input: Omit<PairedTelegramUser, "pairedAt" | "screenshotRepliesEnabled"> & {
      pairedAt?: string;
      screenshotRepliesEnabled?: boolean;
    },
  ): PairedTelegramUser {
    const telegramUserId = normalizeId(input.telegramUserId, "telegramUserId");
    const chatId = normalizeId(input.chatId, "chatId");
    const existing = this.pairedUsers.get(telegramUserId);
    const nowIso = new Date(this.now()).toISOString();

    const user: PairedTelegramUser = {
      telegramUserId,
      chatId,
      username: input.username?.trim().replace(/^@+/, "") || existing?.username,
      firstName: input.firstName?.trim() || existing?.firstName,
      label: input.label?.trim() || existing?.label,
      pairedAt: input.pairedAt ?? existing?.pairedAt ?? nowIso,
      lastSeenAt: input.lastSeenAt ?? existing?.lastSeenAt ?? nowIso,
      screenshotRepliesEnabled:
        input.screenshotRepliesEnabled ??
        existing?.screenshotRepliesEnabled ??
        this.defaultScreenshotRepliesEnabled,
    };

    this.pairedUsers.set(telegramUserId, user);
    this.saveToDisk();
    return { ...user };
  }

  unpairUser(telegramUserId: string | number): boolean {
    const id = String(telegramUserId).trim();
    const deleted = this.pairedUsers.delete(id);
    if (deleted) {
      this.saveToDisk();
    }
    return deleted;
  }

  setScreenshotRepliesEnabled(
    telegramUserId: string | number,
    enabled: boolean,
  ): PairedTelegramUser | undefined {
    const id = String(telegramUserId).trim();
    const user = this.pairedUsers.get(id);
    if (!user) return undefined;
    user.screenshotRepliesEnabled = Boolean(enabled);
    user.lastSeenAt = new Date(this.now()).toISOString();
    this.saveToDisk();
    return { ...user };
  }

  /**
   * Sets `screenshotRepliesEnabled` across all paired users (used by Tauri/CLI global toggle).
   */
  setAllScreenshotRepliesEnabled(enabled: boolean): number {
    let updated = 0;
    for (const user of this.pairedUsers.values()) {
      user.screenshotRepliesEnabled = Boolean(enabled);
      updated += 1;
    }
    if (updated > 0) {
      this.saveToDisk();
    }
    return updated;
  }

  /**
   * Returns count of active (unexpired, unused) pairing challenges.
   */
  getActiveChallengeCount(): number {
    this.pruneExpiredChallenges();
    let count = 0;
    for (const record of this.challenges.values()) {
      if (!record.used) count += 1;
    }
    return count;
  }

  private pruneExpiredChallenges(): void {
    const nowMs = this.now();
    for (const [token, record] of this.challenges.entries()) {
      // Retain recently-used tokens briefly only while within TTL so double-use returns `already_used`,
      // drop once expired past a short grace window.
      if (nowMs > record.expiresAtMs + 60_000) {
        this.challenges.delete(token);
      }
    }
  }

  private loadFromDisk(): void {
    if (!this.storePath || !fs.existsSync(this.storePath)) {
      return;
    }
    const raw = fs.readFileSync(this.storePath, "utf8").trim();
    if (!raw) return;

    const parsed = JSON.parse(raw) as Partial<PersistedPairedUsersFile>;
    if (!Array.isArray(parsed.pairedUsers)) return;

    for (const entry of parsed.pairedUsers) {
      if (!entry || typeof entry !== "object") continue;
      if (!entry.telegramUserId || !entry.chatId) continue;
      const telegramUserId = String(entry.telegramUserId).trim();
      const chatId = String(entry.chatId).trim();
      if (!telegramUserId || !chatId) continue;
      this.pairedUsers.set(telegramUserId, {
        telegramUserId,
        chatId,
        username: typeof entry.username === "string" ? entry.username : undefined,
        firstName: typeof entry.firstName === "string" ? entry.firstName : undefined,
        label: typeof entry.label === "string" ? entry.label : undefined,
        pairedAt:
          typeof entry.pairedAt === "string" && entry.pairedAt.length > 0
            ? entry.pairedAt
            : new Date(this.now()).toISOString(),
        lastSeenAt:
          typeof entry.lastSeenAt === "string" ? entry.lastSeenAt : undefined,
        screenshotRepliesEnabled:
          typeof entry.screenshotRepliesEnabled === "boolean"
            ? entry.screenshotRepliesEnabled
            : this.defaultScreenshotRepliesEnabled,
      });
    }
  }

  private saveToDisk(): void {
    if (!this.storePath) return;

    const dir = path.dirname(this.storePath);
    fs.mkdirSync(dir, { recursive: true });

    // Strictly whitelist fields so a bot token can NEVER be serialized to disk!
    const payload: PersistedPairedUsersFile = {
      version: 1,
      privacyNotice: TELEGRAM_PRIVACY_NOTICE,
      updatedAt: new Date(this.now()).toISOString(),
      pairedUsers: Array.from(this.pairedUsers.values()).map((u) => ({
        telegramUserId: u.telegramUserId,
        chatId: u.chatId,
        ...(u.username ? { username: u.username } : {}),
        ...(u.firstName ? { firstName: u.firstName } : {}),
        ...(u.label ? { label: u.label } : {}),
        pairedAt: u.pairedAt,
        ...(u.lastSeenAt ? { lastSeenAt: u.lastSeenAt } : {}),
        screenshotRepliesEnabled: u.screenshotRepliesEnabled,
      })),
    };

    const json = `${JSON.stringify(payload, null, 2)}\n`;
    const tmpPath = `${this.storePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpPath, json, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, this.storePath);
  }
}
