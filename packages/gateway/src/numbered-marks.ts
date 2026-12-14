import { deflateSync, inflateSync } from "node:zlib";
import {
  NumberedMarkCandidateSchema,
  NumberedMarkScreenshotPayloadSchema,
  type NumberedMarkCandidate,
  type NumberedMarkScreenshotPayload,
  type RedactionBox,
} from "@anvikta-labs/karta-shared";

// ============================================================================
// Constants & Errors (§2.3, §5.2)
// ============================================================================

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const DEFAULT_NUMBERED_MARK_PROMPT_HINGLISH =
  "Kaunsa element choose karna hai? Number (jaise '2' ya '#2') ya uska naam bhejein:" as const;

export class UnredactedScreenshotError extends Error {
  readonly code = "UNREDACTED_SCREENSHOT" as const;

  constructor(
    message = "Refused to mark or send an unredacted screenshot. Screenshots must be vault-redacted before leaving the host (§5.2).",
  ) {
    super(message);
    this.name = "UnredactedScreenshotError";
  }
}

export class InvalidPngError extends Error {
  readonly code = "INVALID_PNG" as const;

  constructor(message: string) {
    super(message);
    this.name = "InvalidPngError";
  }
}

// ============================================================================
// Types
// ============================================================================

export interface RgbaImage {
  width: number;
  height: number;
  /** Tightly packed RGBA pixels, length === width * height * 4. */
  data: Uint8Array;
}

export interface RenderNumberedMarksOptions {
  /** Input PNG bytes (must already be vault-redacted unless `applyRedactionBoxes` is true). */
  pngBuffer: Uint8Array;
  /** Fail-closed gate: must be `true` for already-redacted screenshots. */
  redacted: boolean;
  /** Candidate UI elements to label with numbered badges. */
  candidates: readonly NumberedMarkCandidate[];
  /** Known vault-redacted regions that MUST remain blacked out and untouched by overlays. */
  redactionBoxes?: readonly RedactionBox[];
  /**
   * Optional mode: when `redacted` is `false` AND `applyRedactionBoxes` is `true`
   * with non-empty `redactionBoxes`, blackouts those boxes first before drawing marks.
   */
  applyRedactionBoxes?: boolean;
  /** Whether to draw bounding box outlines around each candidate (default: `true`). */
  drawBoundingBoxes?: boolean;
}

export interface RenderNumberedMarksResult {
  pngBuffer: Buffer;
  width: number;
  height: number;
  badgesDrawn: number[];
  skippedDueToRedaction: number[];
  protectedRedactionBoxCount: number;
}

export interface BuildNumberedMarkPromptOptions {
  /** Redacted PNG buffer (optional when `screenshotRepliesEnabled === false`). */
  pngBuffer?: Uint8Array;
  /** Alternative base64-encoded PNG (optional when `screenshotRepliesEnabled === false`). */
  pngBase64?: string;
  /** Fail-closed gate: required to be `true` whenever a screenshot is processed. */
  redacted?: boolean;
  /** Known vault-redacted regions preserved as blacked-out boxes. */
  redactionBoxes?: readonly RedactionBox[];
  /** Optional pre-mark blackout when `redacted` is `false` and `redactionBoxes` is non-empty. */
  applyRedactionBoxes?: boolean;
  /** Candidate elements to select from. */
  candidates: readonly NumberedMarkCandidate[];
  /** Respects user's `/screenshots on|off` setting (§5.5). */
  screenshotRepliesEnabled: boolean;
  /** Custom Hinglish prompt line. */
  promptHinglish?: string;
  /** Optional secret text redactor applied to candidate labels & prompt text. */
  redactText?: (text: string) => string;
}

export interface BuildNumberedMarkPromptResult {
  mode: "screenshot" | "text_only";
  payload: NumberedMarkScreenshotPayload;
  pngBuffer?: Buffer;
  caption: string;
  textFallback: string;
  badgesDrawn: number[];
  skippedDueToRedaction: number[];
}

export type NumberedMarkParseResult =
  | {
      matched: true;
      candidate: NumberedMarkCandidate;
      matchType: "index" | "word_index" | "ref" | "label_exact" | "label_fuzzy";
    }
  | {
      matched: false;
      reason: "empty" | "out_of_range" | "ambiguous" | "no_match";
      hintHinglish: string;
      ambiguousCandidates?: NumberedMarkCandidate[];
    };

// ============================================================================
// Pure-TS IEEE CRC32 & PNG Codec (Zero Native Dependencies)
// ============================================================================

const CRC32_TABLE = new Uint32Array(256);
(() => {
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    CRC32_TABLE[i] = c >>> 0;
  }
})();

function crc32(parts: readonly Uint8Array[]): number {
  let c = 0xffffffff;
  for (const buf of parts) {
    for (let i = 0; i < buf.length; i += 1) {
      c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Checks whether a buffer starts with the valid 8-byte PNG file signature.
 */
export function isPngBuffer(buf: Uint8Array): boolean {
  if (buf.length < 8) return false;
  for (let i = 0; i < 8; i += 1) {
    if (buf[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function reconstructPngScanlines(
  inflated: Buffer,
  width: number,
  height: number,
  bytesPerPixel: number,
): Uint8Array {
  const stride = width * bytesPerPixel;
  const expectedLength = height * (stride + 1);
  if (inflated.length < expectedLength) {
    throw new InvalidPngError(
      `Inflated PNG buffer too short (${inflated.length} < ${expectedLength}).`,
    );
  }

  const reconstructed = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filterOffset = y * (stride + 1);
    const filterType = inflated[filterOffset]!;
    const rowOutStart = y * stride;
    const prevRowStart = (y - 1) * stride;

    for (let i = 0; i < stride; i += 1) {
      const raw = inflated[filterOffset + 1 + i]!;
      const a = i >= bytesPerPixel ? reconstructed[rowOutStart + i - bytesPerPixel]! : 0;
      const b = y > 0 ? reconstructed[prevRowStart + i]! : 0;
      const c =
        y > 0 && i >= bytesPerPixel
          ? reconstructed[prevRowStart + i - bytesPerPixel]!
          : 0;

      let val: number;
      switch (filterType) {
        case 0:
          val = raw;
          break;
        case 1:
          val = (raw + a) & 0xff;
          break;
        case 2:
          val = (raw + b) & 0xff;
          break;
        case 3:
          val = (raw + ((a + b) >>> 1)) & 0xff;
          break;
        case 4:
          val = (raw + paethPredictor(a, b, c)) & 0xff;
          break;
        default:
          throw new InvalidPngError(`Unknown PNG scanline filter type: ${filterType}.`);
      }
      reconstructed[rowOutStart + i] = val;
    }
  }
  return reconstructed;
}

function expandReconstructedToRgba(
  reconstructed: Uint8Array,
  width: number,
  height: number,
  colorType: number,
  palette: Buffer | null,
  trns: Buffer | null,
): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 6) {
    rgba.set(reconstructed);
    return rgba;
  }
  if (colorType === 2) {
    for (let p = 0; p < width * height; p += 1) {
      const si = p * 3;
      const di = p * 4;
      rgba[di] = reconstructed[si]!;
      rgba[di + 1] = reconstructed[si + 1]!;
      rgba[di + 2] = reconstructed[si + 2]!;
      rgba[di + 3] = 255;
    }
    return rgba;
  }
  if (colorType === 0) {
    for (let p = 0; p < width * height; p += 1) {
      const g = reconstructed[p]!;
      const di = p * 4;
      rgba[di] = g;
      rgba[di + 1] = g;
      rgba[di + 2] = g;
      rgba[di + 3] = 255;
    }
    return rgba;
  }
  if (colorType === 4) {
    for (let p = 0; p < width * height; p += 1) {
      const g = reconstructed[p * 2]!;
      const a = reconstructed[p * 2 + 1]!;
      const di = p * 4;
      rgba[di] = g;
      rgba[di + 1] = g;
      rgba[di + 2] = g;
      rgba[di + 3] = a;
    }
    return rgba;
  }
  if (colorType === 3 && palette) {
    for (let p = 0; p < width * height; p += 1) {
      const idx = reconstructed[p]!;
      const di = p * 4;
      rgba[di] = palette[idx * 3] ?? 0;
      rgba[di + 1] = palette[idx * 3 + 1] ?? 0;
      rgba[di + 2] = palette[idx * 3 + 2] ?? 0;
      rgba[di + 3] = trns && idx < trns.length ? trns[idx]! : 255;
    }
  }
  return rgba;
}

/**
 * Decodes a standard non-interlaced 8-bit PNG (color types 0, 2, 3, 4, 6)
 * into a flat RGBA `Uint8Array` using only `node:zlib`.
 */
export function decodePngToRgba(input: Uint8Array): RgbaImage {
  const buf = Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);

  if (!isPngBuffer(buf)) {
    throw new InvalidPngError("Input buffer does not have a valid PNG signature.");
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let sawIhdr = false;
  let sawIend = false;

  const idatChunks: Buffer[] = [];
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const typeBytes = buf.subarray(offset + 4, offset + 8);
    const type = typeBytes.toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcEnd = dataEnd + 4;

    if (crcEnd > buf.length) {
      throw new InvalidPngError(`Truncated PNG chunk "${type}".`);
    }

    const chunkData = buf.subarray(dataStart, dataEnd);
    const expectedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = crc32([typeBytes, chunkData]);
    if (expectedCrc !== actualCrc) {
      throw new InvalidPngError(`CRC mismatch in PNG chunk "${type}".`);
    }

    if (type === "IHDR") {
      if (length !== 13) {
        throw new InvalidPngError(`Invalid IHDR length: ${length}.`);
      }
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8]!;
      colorType = chunkData[9]!;
      const compression = chunkData[10]!;
      const filterMethod = chunkData[11]!;
      interlace = chunkData[12]!;

      if (width <= 0 || height <= 0 || width > 16_384 || height > 16_384) {
        throw new InvalidPngError(`Unsupported PNG dimensions: ${width}x${height}.`);
      }
      if (bitDepth !== 8) {
        throw new InvalidPngError(`Unsupported PNG bit depth: ${bitDepth} (expected 8).`);
      }
      if (compression !== 0 || filterMethod !== 0) {
        throw new InvalidPngError("Unsupported PNG compression or filter method.");
      }
      if (interlace !== 0) {
        throw new InvalidPngError("Interlaced PNG images are not supported.");
      }
      sawIhdr = true;
    } else if (type === "PLTE") {
      palette = Buffer.from(chunkData);
    } else if (type === "tRNS") {
      trns = Buffer.from(chunkData);
    } else if (type === "IDAT") {
      idatChunks.push(chunkData);
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }

    offset = crcEnd;
  }

  if (!sawIhdr || !sawIend || idatChunks.length === 0) {
    throw new InvalidPngError("Incomplete PNG structure (missing IHDR, IDAT, or IEND).");
  }

  const bytesPerPixelMap: Readonly<Record<number, number>> = {
    0: 1,
    2: 3,
    3: 1,
    4: 2,
    6: 4,
  };
  const bytesPerPixel = bytesPerPixelMap[colorType];
  if (bytesPerPixel === undefined) {
    throw new InvalidPngError(`Unsupported PNG color type: ${colorType}.`);
  }
  if (colorType === 3 && !palette) {
    throw new InvalidPngError("Indexed PNG is missing PLTE palette chunk.");
  }

  const compressed = Buffer.concat(idatChunks);
  let inflated: Buffer;
  try {
    inflated = inflateSync(compressed);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new InvalidPngError(`Failed to inflate PNG IDAT data: ${msg}`);
  }

  const reconstructed = reconstructPngScanlines(inflated, width, height, bytesPerPixel);
  const rgba = expandReconstructedToRgba(reconstructed, width, height, colorType, palette, trns);
  return { width, height, data: rgba };
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32([typeBuf, data]), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Encodes a raw RGBA image into a valid 8-bit RGBA PNG Buffer using `node:zlib`.
 */
export function encodeRgbaToPng(image: RgbaImage): Buffer {
  const { width, height, data } = image;
  if (width <= 0 || height <= 0 || data.length !== width * height * 4) {
    throw new InvalidPngError(
      `Invalid RGBA image dimensions (${width}x${height}, bytes=${data.length}).`,
    );
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const rawScanlines = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    const dst = y * (stride + 1);
    rawScanlines[dst] = 0; // filter: None
    const src = y * stride;
    rawScanlines.set(data.subarray(src, src + stride), dst + 1);
  }

  const compressed = deflateSync(rawScanlines, { level: 6 });

  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * Utility helper: creates a solid-color RGBA PNG buffer (useful for fixtures/tests).
 */
export function createSolidRgbaPng(
  width: number,
  height: number,
  rgba: readonly [number, number, number, number] = [245, 247, 250, 255],
): Buffer {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = rgba[0];
    data[i + 1] = rgba[1];
    data[i + 2] = rgba[2];
    data[i + 3] = rgba[3];
  }
  return encodeRgbaToPng({ width, height, data });
}

// ============================================================================
// Pure-JS 5x7 Bitmap Digit Font & High-Contrast Rounded Badge Renderer
// ============================================================================

/** Clean 5x7 pixel glyphs for digits '0'–'9' (MSB on left: bit 4 -> bit 0). */
const DIGIT_FONT_5X7: Readonly<Record<string, readonly number[]>> = {
  "0": [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
  "1": [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  "2": [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
  "3": [0b01110, 0b10001, 0b00001, 0b00110, 0b00001, 0b10001, 0b01110],
  "4": [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
  "5": [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
  "6": [0b01110, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b01110],
  "7": [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
  "8": [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
  "9": [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
};

interface IntRect {
  x0: number;
  y0: number;
  x1: number; // exclusive
  y1: number; // exclusive
}

function clampRect(
  x: number,
  y: number,
  width: number,
  height: number,
  imgWidth: number,
  imgHeight: number,
  padding = 0,
): IntRect {
  const x0 = Math.max(0, Math.floor(x - padding));
  const y0 = Math.max(0, Math.floor(y - padding));
  const x1 = Math.min(imgWidth, Math.ceil(x + width + padding));
  const y1 = Math.min(imgHeight, Math.ceil(y + height + padding));
  return { x0, y0, x1, y1 };
}

function rectsIntersect(a: IntRect, b: IntRect): boolean {
  return a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
}

function pointInAnyRect(x: number, y: number, rects: readonly IntRect[]): boolean {
  for (const r of rects) {
    if (x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1) {
      return true;
    }
  }
  return false;
}

function setPixelProtected(
  img: RgbaImage,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  a: number,
  protectedRects: readonly IntRect[],
): void {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  if (pointInAnyRect(x, y, protectedRects)) return;
  const idx = (y * img.width + x) * 4;
  if (a >= 255) {
    img.data[idx] = r;
    img.data[idx + 1] = g;
    img.data[idx + 2] = b;
    img.data[idx + 3] = 255;
  } else {
    const alpha = a / 255;
    const inv = 1 - alpha;
    img.data[idx] = Math.round(r * alpha + img.data[idx]! * inv);
    img.data[idx + 1] = Math.round(g * alpha + img.data[idx + 1]! * inv);
    img.data[idx + 2] = Math.round(b * alpha + img.data[idx + 2]! * inv);
    img.data[idx + 3] = 255;
  }
}

function fillRectBlackout(img: RgbaImage, rect: IntRect): void {
  for (let y = rect.y0; y < rect.y1; y += 1) {
    for (let x = rect.x0; x < rect.x1; x += 1) {
      const idx = (y * img.width + x) * 4;
      img.data[idx] = 0;
      img.data[idx + 1] = 0;
      img.data[idx + 2] = 0;
      img.data[idx + 3] = 255;
    }
  }
}

function drawBoundingBoxOutline(
  img: RgbaImage,
  box: IntRect,
  protectedRects: readonly IntRect[],
): void {
  if (box.x1 - box.x0 < 2 || box.y1 - box.y0 < 2) return;

  // 2px vivid crimson/orange border with 1px white contrast halo on the outside
  for (let x = box.x0 - 1; x <= box.x1; x += 1) {
    setPixelProtected(img, x, box.y0 - 1, 255, 255, 255, 220, protectedRects);
    setPixelProtected(img, x, box.y1, 255, 255, 255, 220, protectedRects);
  }
  for (let y = box.y0 - 1; y <= box.y1; y += 1) {
    setPixelProtected(img, box.x0 - 1, y, 255, 255, 255, 220, protectedRects);
    setPixelProtected(img, box.x1, y, 255, 255, 255, 220, protectedRects);
  }

  for (let t = 0; t < 2; t += 1) {
    for (let x = box.x0; x < box.x1; x += 1) {
      setPixelProtected(img, x, box.y0 + t, 234, 88, 12, 255, protectedRects);
      setPixelProtected(img, x, box.y1 - 1 - t, 234, 88, 12, 255, protectedRects);
    }
    for (let y = box.y0; y < box.y1; y += 1) {
      setPixelProtected(img, box.x0 + t, y, 234, 88, 12, 255, protectedRects);
      setPixelProtected(img, box.x1 - 1 - t, y, 234, 88, 12, 255, protectedRects);
    }
  }
}

function isInsideRoundedRect(
  dx: number,
  dy: number,
  w: number,
  h: number,
  radius: number,
): boolean {
  if (dx < 0 || dy < 0 || dx >= w || dy >= h) return false;
  const r = Math.min(radius, Math.floor(w / 2), Math.floor(h / 2));
  if (r <= 0) return true;

  let cx = dx;
  let cy = dy;
  if (dx < r) cx = r - 1 - dx;
  else if (dx >= w - r) cx = dx - (w - r);
  else return true;

  if (dy < r) cy = r - 1 - dy;
  else if (dy >= h - r) cy = dy - (h - r);
  else return true;

  return cx * cx + cy * cy <= r * r;
}

function drawDigitGlyph(
  img: RgbaImage,
  rows: readonly number[],
  gx: number,
  startY: number,
  scale: number,
  protectedRects: readonly IntRect[],
): void {
  for (let row = 0; row < 7; row += 1) {
    const bits = rows[row]!;
    for (let col = 0; col < 5; col += 1) {
      if (((bits >>> (4 - col)) & 1) === 0) continue;
      for (let sy = 0; sy < scale; sy += 1) {
        for (let sx = 0; sx < scale; sx += 1) {
          setPixelProtected(
            img,
            gx + col * scale + sx,
            startY + row * scale + sy,
            255,
            255,
            255,
            255,
            protectedRects,
          );
        }
      }
    }
  }
}

function drawRoundedBadge(
  img: RgbaImage,
  text: string,
  x0: number,
  y0: number,
  badgeW: number,
  badgeH: number,
  scale: number,
  protectedRects: readonly IntRect[],
): void {
  const radius = Math.max(3, scale * 3);

  // Outer 1px white contrast border + crimson fill
  for (let dy = 0; dy < badgeH; dy += 1) {
    for (let dx = 0; dx < badgeW; dx += 1) {
      if (!isInsideRoundedRect(dx, dy, badgeW, badgeH, radius)) continue;
      const isBorder =
        !isInsideRoundedRect(dx - 1, dy - 1, badgeW - 2, badgeH - 2, Math.max(1, radius - 1));
      if (isBorder) {
        setPixelProtected(img, x0 + dx, y0 + dy, 255, 255, 255, 255, protectedRects);
      } else {
        setPixelProtected(img, x0 + dx, y0 + dy, 220, 38, 38, 255, protectedRects);
      }
    }
  }

  const glyphW = 5 * scale;
  const glyphH = 7 * scale;
  const gap = scale;
  const totalTextW = text.length * glyphW + Math.max(0, text.length - 1) * gap;
  const startX = x0 + Math.floor((badgeW - totalTextW) / 2);
  const startY = y0 + Math.floor((badgeH - glyphH) / 2);

  for (let chIdx = 0; chIdx < text.length; chIdx += 1) {
    const rows = DIGIT_FONT_5X7[text[chIdx]!];
    if (!rows) continue;
    drawDigitGlyph(img, rows, startX + chIdx * (glyphW + gap), startY, scale, protectedRects);
  }
}

function chooseBadgeRect(
  box: IntRect,
  badgeW: number,
  badgeH: number,
  imgWidth: number,
  imgHeight: number,
  protectedRects: readonly IntRect[],
  placedBadges: readonly IntRect[],
): IntRect | null {
  const clampOrigin = (x: number, y: number): IntRect => {
    const x0 = Math.max(0, Math.min(imgWidth - badgeW, Math.round(x)));
    const y0 = Math.max(0, Math.min(imgHeight - badgeH, Math.round(y)));
    return { x0, y0, x1: x0 + badgeW, y1: y0 + badgeH };
  };

  // Candidate anchor positions in priority order: top-left corner, above-left, top-right, bottom-left, bottom-right, left/right outside.
  const anchors: IntRect[] = [
    clampOrigin(box.x0 - 2, box.y0 - 2),
    clampOrigin(box.x0, box.y0 - badgeH - 2),
    clampOrigin(box.x1 - badgeW + 2, box.y0 - 2),
    clampOrigin(box.x0 - 2, box.y1 - badgeH + 2),
    clampOrigin(box.x1 - badgeW + 2, box.y1 - badgeH + 2),
    clampOrigin(box.x0 - badgeW - 3, box.y0),
    clampOrigin(box.x1 + 3, box.y0),
    clampOrigin(box.x0, box.y1 + 3),
  ];

  // Pass 1: zero overlap with protected redaction boxes AND zero overlap with other badges
  for (const candidate of anchors) {
    if (
      !protectedRects.some((pr) => rectsIntersect(candidate, pr)) &&
      !placedBadges.some((pb) => rectsIntersect(candidate, pb))
    ) {
      return candidate;
    }
  }

  // Pass 2: zero overlap with protected redaction boxes (allow minor badge overlap only if unavoidable)
  for (const candidate of anchors) {
    if (!protectedRects.some((pr) => rectsIntersect(candidate, pr))) {
      return candidate;
    }
  }

  return null;
}

/**
 * Renders crisp high-contrast numbered badges (`1`, `2`, `3`, ...) onto an
 * ALREADY vault-redacted PNG screenshot using pure TypeScript (`node:zlib`).
 *
 * Security invariants (§2.3, §5.2):
 * - Fail-closed: throws `UnredactedScreenshotError` when `redacted !== true`
 *   (unless `applyRedactionBoxes: true` with non-empty `redactionBoxes` is explicitly supplied).
 * - Never draws over or uncovers any pixel inside `redactionBoxes`.
 */
export function renderNumberedMarkScreenshot(
  options: RenderNumberedMarksOptions,
): RenderNumberedMarksResult {
  const redactionBoxes = options.redactionBoxes ?? [];
  const shouldApplyPreBlackout =
    !options.redacted &&
    options.applyRedactionBoxes === true &&
    redactionBoxes.length > 0;

  if (!options.redacted && !shouldApplyPreBlackout) {
    throw new UnredactedScreenshotError();
  }

  const image = decodePngToRgba(options.pngBuffer);
  const protectedRects = redactionBoxes
    .map((box) =>
      clampRect(
        box.x,
        box.y,
        box.width,
        box.height,
        image.width,
        image.height,
        box.padding ?? 0,
      ),
    )
    .filter((r) => r.x1 > r.x0 && r.y1 > r.y0);

  if (shouldApplyPreBlackout) {
    for (const rect of protectedRects) {
      fillRectBlackout(image, rect);
    }
  }

  const scale = image.width >= 200 && image.height >= 120 ? 2 : 1;
  const drawBoxes = options.drawBoundingBoxes ?? true;
  const placedBadges: IntRect[] = [];
  const badgesDrawn: number[] = [];
  const skippedDueToRedaction: number[] = [];

  for (const rawCandidate of options.candidates) {
    const candidate = NumberedMarkCandidateSchema.parse(rawCandidate);
    const labelStr = String(candidate.index);
    const boxRect = clampRect(
      candidate.box.x,
      candidate.box.y,
      candidate.box.width,
      candidate.box.height,
      image.width,
      image.height,
    );

    if (drawBoxes) {
      drawBoundingBoxOutline(image, boxRect, protectedRects);
    }

    const glyphW = 5 * scale;
    const glyphH = 7 * scale;
    const padX = Math.max(4, scale * 4);
    const padY = Math.max(3, scale * 3);
    const badgeW = Math.min(
      image.width,
      labelStr.length * glyphW + Math.max(0, labelStr.length - 1) * scale + padX * 2,
    );
    const badgeH = Math.min(image.height, glyphH + padY * 2);

    const badgeRect = chooseBadgeRect(
      boxRect,
      badgeW,
      badgeH,
      image.width,
      image.height,
      protectedRects,
      placedBadges,
    );

    if (!badgeRect) {
      skippedDueToRedaction.push(candidate.index);
      continue;
    }

    drawRoundedBadge(
      image,
      labelStr,
      badgeRect.x0,
      badgeRect.y0,
      badgeW,
      badgeH,
      scale,
      protectedRects,
    );
    placedBadges.push(badgeRect);
    badgesDrawn.push(candidate.index);
  }

  return {
    pngBuffer: encodeRgbaToPng(image),
    width: image.width,
    height: image.height,
    badgesDrawn,
    skippedDueToRedaction,
    protectedRedactionBoxCount: protectedRects.length,
  };
}

// ============================================================================
// High-Level Prompt Builder (Screenshot vs Text-Only Fallback)
// ============================================================================

/**
 * Formats candidates into a clean Hinglish text list used both as screenshot caption
 * and as the full text-only fallback when `screenshotRepliesEnabled === false`.
 */
export function formatNumberedCandidatesText(
  candidates: readonly NumberedMarkCandidate[],
  promptHinglish: string = DEFAULT_NUMBERED_MARK_PROMPT_HINGLISH,
  redactText?: (text: string) => string,
): string {
  const safePrompt = redactText ? redactText(promptHinglish) : promptHinglish;
  const lines = [safePrompt];
  for (const c of candidates) {
    const label = redactText ? redactText(c.label) : c.label;
    const roleTag = c.role ? ` (${c.role})` : "";
    lines.push(`${c.index}. ${label}${roleTag}`);
  }
  return lines.join("\n");
}

/**
 * Builds a ready-to-send numbered-mark prompt for Telegram Lite tier (§2.3, §5.2, §5.5).
 *
 * - When `screenshotRepliesEnabled === false`: returns text-only numbered list with NO PNG.
 * - When `screenshotRepliesEnabled === true`: enforces fail-closed redaction gate and
 *   renders numbered badges onto the redacted PNG.
 */
export function buildNumberedMarkPrompt(
  options: BuildNumberedMarkPromptOptions,
): BuildNumberedMarkPromptResult {
  const redact = options.redactText;
  const sanitizedCandidates = options.candidates.map((c) => {
    const parsed = NumberedMarkCandidateSchema.parse(c);
    return {
      ...parsed,
      label: redact ? redact(parsed.label) : parsed.label,
    };
  });

  const promptHinglish = redact
    ? redact(options.promptHinglish ?? DEFAULT_NUMBERED_MARK_PROMPT_HINGLISH)
    : (options.promptHinglish ?? DEFAULT_NUMBERED_MARK_PROMPT_HINGLISH);
  const textFallback = formatNumberedCandidatesText(
    sanitizedCandidates,
    promptHinglish,
    redact,
  );

  if (!options.screenshotRepliesEnabled) {
    const payload = NumberedMarkScreenshotPayloadSchema.parse({
      mimeType: "image/png",
      redacted: true,
      redactedBoxes: options.redactionBoxes ?? [],
      candidates: sanitizedCandidates,
      screenshotRepliesEnabled: false,
      textFallback,
      promptHinglish,
    });
    return {
      mode: "text_only",
      payload,
      caption: textFallback,
      textFallback,
      badgesDrawn: [],
      skippedDueToRedaction: [],
    };
  }

  const rawPng =
    options.pngBuffer ??
    (options.pngBase64 ? Buffer.from(options.pngBase64, "base64") : undefined);
  if (!rawPng || rawPng.length === 0) {
    throw new InvalidPngError(
      "pngBuffer or pngBase64 is required when screenshotRepliesEnabled is true.",
    );
  }

  const rendered = renderNumberedMarkScreenshot({
    pngBuffer: rawPng,
    redacted: Boolean(options.redacted),
    redactionBoxes: options.redactionBoxes,
    applyRedactionBoxes: options.applyRedactionBoxes,
    candidates: sanitizedCandidates,
  });

  const payload = NumberedMarkScreenshotPayloadSchema.parse({
    pngBase64: rendered.pngBuffer.toString("base64"),
    mimeType: "image/png",
    width: rendered.width,
    height: rendered.height,
    redacted: true,
    redactedBoxes: options.redactionBoxes ?? [],
    candidates: sanitizedCandidates,
    screenshotRepliesEnabled: true,
    textFallback,
    promptHinglish,
  });

  return {
    mode: "screenshot",
    payload,
    pngBuffer: rendered.pngBuffer,
    caption: textFallback,
    textFallback,
    badgesDrawn: rendered.badgesDrawn,
    skippedDueToRedaction: rendered.skippedDueToRedaction,
  };
}

// ============================================================================
// Deterministic Hinglish/English Reply Parser (§2.3)
// ============================================================================

const DEVANAGARI_DIGITS: Readonly<Record<string, string>> = {
  "०": "0",
  "१": "1",
  "२": "2",
  "३": "3",
  "४": "4",
  "५": "5",
  "६": "6",
  "७": "7",
  "८": "8",
  "९": "9",
};

const WORD_TO_INDEX: Readonly<Record<string, number>> = {
  one: 1,
  first: 1,
  "1st": 1,
  ek: 1,
  pehla: 1,
  pahla: 1,
  pehle: 1,
  two: 2,
  second: 2,
  "2nd": 2,
  do: 2,
  dusra: 2,
  doosra: 2,
  three: 3,
  third: 3,
  "3rd": 3,
  teen: 3,
  teesra: 3,
  tisra: 3,
  four: 4,
  fourth: 4,
  "4th": 4,
  chaar: 4,
  char: 4,
  chautha: 4,
  five: 5,
  fifth: 5,
  "5th": 5,
  paanch: 5,
  panch: 5,
  paanchva: 5,
  panchwa: 5,
  six: 6,
  sixth: 6,
  "6th": 6,
  chhe: 6,
  cheh: 6,
  chhatha: 6,
  seven: 7,
  seventh: 7,
  "7th": 7,
  saat: 7,
  sat: 7,
  saatva: 7,
  satwa: 7,
  eight: 8,
  eighth: 8,
  "8th": 8,
  aath: 8,
  aathva: 8,
  nine: 9,
  ninth: 9,
  "9th": 9,
  nau: 9,
  nauva: 9,
  ten: 10,
  tenth: 10,
  "10th": 10,
  das: 10,
  dasva: 10,
  daswa: 10,
};

const HINGLISH_ACTION_FILLER_WORDS = new Set([
  "click",
  "karo",
  "kar",
  "do",
  "par",
  "pe",
  "dabao",
  "daba",
  "select",
  "choose",
  "open",
  "kholo",
  "press",
  "tap",
  "wala",
  "waala",
  "wali",
  "waali",
  "button",
  "option",
  "item",
  "number",
  "no",
  "num",
  "please",
  "plz",
  "bro",
  "bhai",
  "ko",
  "ya",
  "haan",
  "ha",
]);

const HINGLISH_ACTION_FILLER_RE =
  /\b(click|karo|kar|do|par|pe|dabao|daba|select|choose|open|kholo|press|tap|wala|waala|wali|waali|button|option|item|number|no|num|please|plz|bro|bhai|ko|ya|haan|ha)\b/gi;

function normalizeReplyText(raw: string): string {
  const asciiDigits = raw.replace(/[०-९]/g, (d) => DEVANAGARI_DIGITS[d] ?? d);
  return asciiDigits.trim().replace(/\s+/g, " ");
}

function normalizeLabelForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function matchWordNumberReply(
  lowerClean: string,
  byIndex: ReadonlyMap<number, NumberedMarkCandidate>,
  rangeLabel: string,
): NumberedMarkParseResult | null {
  const tokens = lowerClean.split(" ").filter(Boolean);
  if (tokens.length === 0 || tokens.length > 8) return null;

  const matchedIndices = new Set<number>();
  for (const token of tokens) {
    const idx = WORD_TO_INDEX[token];
    if (idx !== undefined) matchedIndices.add(idx);
  }
  if (matchedIndices.size !== 1) return null;

  const [onlyIdx] = matchedIndices;
  // Ensure remaining tokens are just filler words (stateless Set lookup — no /g RegExp lastIndex mutation).
  const nonNumberNonFiller = tokens.filter(
    (t) => WORD_TO_INDEX[t] === undefined && !HINGLISH_ACTION_FILLER_WORDS.has(t),
  );
  if (nonNumberNonFiller.length > 0 || onlyIdx === undefined) return null;

  const found = byIndex.get(onlyIdx);
  if (found) {
    return { matched: true, candidate: found, matchType: "word_index" };
  }
  return {
    matched: false,
    reason: "out_of_range",
    hintHinglish: `Number ${onlyIdx} list mein nahi hai. Kripya ${rangeLabel} ke beech ka number bhejein.`,
  };
}

/**
 * Deterministically maps a user's Hinglish/English reply (e.g. `"2"`, `"#2"`,
 * `"2 number"`, `"2 wala"`, `"dusra"`, `"Book Now"`, `"Book Now par click karo"`)
 * back to the selected numbered-mark candidate.
 */
export function parseNumberedMarkReply(
  rawReply: string,
  candidates: readonly NumberedMarkCandidate[],
): NumberedMarkParseResult {
  const validIndexes = candidates.map((c) => c.index).sort((a, b) => a - b);
  const rangeLabel =
    validIndexes.length > 0
      ? `${validIndexes[0]}–${validIndexes[validIndexes.length - 1]}`
      : "list";
  const defaultHint = `Kripya sahi number (${rangeLabel}) ya element ka naam bhejein.`;

  const normalized = normalizeReplyText(rawReply);
  if (!normalized || candidates.length === 0) {
    return {
      matched: false,
      reason: "empty",
      hintHinglish: defaultHint,
    };
  }

  const byIndex = new Map<number, NumberedMarkCandidate>();
  for (const c of candidates) {
    byIndex.set(c.index, c);
  }

  const refMatch = /^(@[eu][1-9]\d*)$/i.exec(normalized);
  if (refMatch?.[1]) {
    const targetRef = refMatch[1].toLowerCase();
    const found = candidates.find((c) => c.ref?.toLowerCase() === targetRef);
    if (found) {
      return { matched: true, candidate: found, matchType: "ref" };
    }
  }

  const numericPatterns: readonly RegExp[] = [
    /^#?\s*\(?(\d+)\)?[.)]?$/,
    /^(?:no\.?|num(?:ber)?|option|item|mark|badge|box|click|select|choose|tap|press)\s*#?\s*(\d+)(?:\s+(?:number|no\.?|wala|waala|wali|par|pe|click|karo|dabao|select|choose|button|please|plz))*$/i,
    /^#?\s*(\d+)\s+(?:number|no\.?|num|wala|waala|wali|waali|par|pe|click|dabao|daba|select|choose|open|kholo|karo|button|option)(?:\s+.*)?$/i,
  ];

  for (const pattern of numericPatterns) {
    const m = pattern.exec(normalized);
    if (!m?.[1]) continue;
    const idx = Number.parseInt(m[1], 10);
    const found = byIndex.get(idx);
    if (found) {
      return { matched: true, candidate: found, matchType: "index" };
    }
    return {
      matched: false,
      reason: "out_of_range",
      hintHinglish: `Number ${idx} list mein nahi hai. Kripya ${rangeLabel} ke beech ka number ya element ka naam bhejein.`,
    };
  }

  // Exact case-insensitive label match BEFORE Hinglish word-index (in case a button is literally named "One")
  const lowerClean = normalizeLabelForMatch(normalized);
  const exactMatches = candidates.filter(
    (c) => normalizeLabelForMatch(c.label) === lowerClean,
  );
  if (exactMatches.length === 1) {
    return {
      matched: true,
      candidate: exactMatches[0]!,
      matchType: "label_exact",
    };
  }

  const wordMatch = matchWordNumberReply(lowerClean, byIndex, rangeLabel);
  if (wordMatch) return wordMatch;

  // Stripped Hinglish label matching (e.g. "Book Now par click karo" -> "book now")
  const stripped = normalizeLabelForMatch(
    normalized.replace(HINGLISH_ACTION_FILLER_RE, " "),
  );
  const query = stripped || lowerClean;
  if (query.length >= 2) {
    const exactStripped = candidates.filter(
      (c) => normalizeLabelForMatch(c.label) === query,
    );
    if (exactStripped.length === 1) {
      return {
        matched: true,
        candidate: exactStripped[0]!,
        matchType: "label_exact",
      };
    }

    const fuzzyMatches = candidates.filter((c) => {
      const candNorm = normalizeLabelForMatch(c.label);
      return candNorm.includes(query) || (candNorm.length >= 3 && query.includes(candNorm));
    });

    if (fuzzyMatches.length === 1) {
      return {
        matched: true,
        candidate: fuzzyMatches[0]!,
        matchType: "label_fuzzy",
      };
    }

    if (fuzzyMatches.length > 1) {
      const optionsSummary = fuzzyMatches
        .map((c) => `${c.index}. ${c.label}`)
        .join(", ");
      return {
        matched: false,
        reason: "ambiguous",
        ambiguousCandidates: fuzzyMatches,
        hintHinglish: `Ek se zyada options match hue (${optionsSummary}). Kripya exact number bhejein.`,
      };
    }
  }

  return {
    matched: false,
    reason: "no_match",
    hintHinglish: defaultHint,
  };
}
