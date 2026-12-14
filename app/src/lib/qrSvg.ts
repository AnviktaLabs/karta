/**
 * Pure-TypeScript deterministic QR-style visual SVG generator used ONLY as a
 * preview fallback when Karta Core is offline. When connected to Karta Core,
 * the UI renders Core/Gateway's real scannable `qrSvg` payload directly via
 * `<img src="data:image/svg+xml;...">`.
 */

export function generatePreviewQrSvg(payload: string): string {
  const size = 25;
  const cells: boolean[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => false),
  );

  const placeFinder = (ox: number, oy: number) => {
    for (let y = 0; y < 7; y++) {
      for (let x = 0; x < 7; x++) {
        const border = x === 0 || x === 6 || y === 0 || y === 6;
        const inner = x >= 2 && x <= 4 && y >= 2 && y <= 4;
        cells[oy + y][ox + x] = border || inner;
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(size - 7, 0);
  placeFinder(0, size - 7);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    cells[6][i] = i % 2 === 0;
    cells[i][6] = i % 2 === 0;
  }

  // Alignment box near bottom-right
  for (let y = size - 9; y <= size - 5; y++) {
    for (let x = size - 9; x <= size - 5; x++) {
      const border = x === size - 9 || x === size - 5 || y === size - 9 || y === size - 5;
      const center = x === size - 7 && y === size - 7;
      cells[y][x] = border || center;
    }
  }

  // Deterministic bit-stream fill from payload hash
  let hash = 2166136261;
  for (let i = 0; i < payload.length; i++) {
    hash ^= payload.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }

  const isReserved = (x: number, y: number): boolean => {
    if (x < 8 && y < 8) return true;
    if (x >= size - 8 && y < 8) return true;
    if (x < 8 && y >= size - 8) return true;
    if (x === 6 || y === 6) return true;
    if (x >= size - 9 && x <= size - 5 && y >= size - 9 && y <= size - 5) return true;
    return false;
  };

  let state = hash >>> 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (isReserved(x, y)) continue;
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      cells[y][x] = (state & 1) === 1;
    }
  }

  const modulePx = 6;
  const quiet = 12;
  const dim = size * modulePx + quiet * 2;
  const rects: string[] = [];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (cells[y][x]) {
        rects.push(
          `<rect x="${quiet + x * modulePx}" y="${quiet + y * modulePx}" width="${modulePx}" height="${modulePx}"/>`,
        );
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" shape-rendering="crispEdges"><rect width="${dim}" height="${dim}" fill="#ffffff"/><g fill="#141923">${rects.join("")}</g></svg>`;
}

export function svgToSafeDataUri(svgMarkup: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;
}
