/**
 * Pure RGBA pixel helpers for circular icon uploads (Corner avatars & category icons).
 * Ensures transparent round cutouts trim edge-to-edge without padding rings and strips
 * accidental solid black outer borders/corners from opaque circular images.
 */

export function isNearBlackPixel(r, g, b, maxChannel = 36, maxChroma = 18) {
  const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
  if (maxC > maxChannel) return false;
  const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
  return (maxC - minC) <= maxChroma;
}

export function inspectImagePixels(pixels, width, height, options = {}) {
  const { circularIcon = false } = options;
  const tightThreshold = circularIcon ? 48 : 10;

  let hasAlpha = false;
  let tightMinX = width;
  let tightMinY = height;
  let tightMaxX = -1;
  let tightMaxY = -1;
  let softMinX = width;
  let softMinY = height;
  let softMaxX = -1;
  let softMaxY = -1;
  let anyMinX = width;
  let anyMinY = height;
  let anyMaxX = -1;
  let anyMaxY = -1;

  for (let y = 0; y < height; y++) {
    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x++) {
      const alpha = pixels[rowOffset + x * 4 + 3];
      if (alpha < 255) hasAlpha = true;
      if (alpha > 0) {
        if (x < anyMinX) anyMinX = x;
        if (x > anyMaxX) anyMaxX = x;
        if (y < anyMinY) anyMinY = y;
        if (y > anyMaxY) anyMaxY = y;
      }
      if (alpha > 10) {
        if (x < softMinX) softMinX = x;
        if (x > softMaxX) softMaxX = x;
        if (y < softMinY) softMinY = y;
        if (y > softMaxY) softMaxY = y;
      }
      if (alpha > tightThreshold) {
        if (x < tightMinX) tightMinX = x;
        if (x > tightMaxX) tightMaxX = x;
        if (y < tightMinY) tightMinY = y;
        if (y > tightMaxY) tightMaxY = y;
      }
    }
  }

  if (tightMaxX >= tightMinX && tightMaxY >= tightMinY) {
    return { hasAlpha, minX: tightMinX, minY: tightMinY, maxX: tightMaxX, maxY: tightMaxY };
  }
  if (softMaxX >= softMinX && softMaxY >= softMinY) {
    return { hasAlpha, minX: softMinX, minY: softMinY, maxX: softMaxX, maxY: softMaxY };
  }
  return { hasAlpha, minX: anyMinX, minY: anyMinY, maxX: anyMaxX, maxY: anyMaxY };
}

export function stripCircularBlackBorder(pixels, width, height, region = null) {
  const rMinX = region ? Math.max(0, region.minX) : 0;
  const rMinY = region ? Math.max(0, region.minY) : 0;
  const rMaxX = region ? Math.min(width - 1, region.maxX) : (width - 1);
  const rMaxY = region ? Math.min(height - 1, region.maxY) : (height - 1);
  const regW = rMaxX - rMinX + 1;
  const regH = rMaxY - rMinY + 1;

  if (regW < 16 || regH < 16) {
    return { modified: false, minX: rMinX, minY: rMinY, maxX: rMaxX, maxY: rMaxY, removedCount: 0 };
  }

  const corners = [
    [rMinX, rMinY],
    [rMaxX, rMinY],
    [rMinX, rMaxY],
    [rMaxX, rMaxY]
  ];
  for (const [cx, cy] of corners) {
    const idx = (cy * width + cx) * 4;
    if (pixels[idx + 3] < 200 || !isNearBlackPixel(pixels[idx], pixels[idx + 1], pixels[idx + 2], 36, 18)) {
      return { modified: false, minX: rMinX, minY: rMinY, maxX: rMaxX, maxY: rMaxY, removedCount: 0 };
    }
  }

  let perimeterCount = 0;
  let nearBlackPerimeterCount = 0;
  const seedCoords = [];

  const checkPerimeterPixel = (x, y) => {
    perimeterCount++;
    const idx = (y * width + x) * 4;
    if (pixels[idx + 3] >= 200 && isNearBlackPixel(pixels[idx], pixels[idx + 1], pixels[idx + 2], 44, 20)) {
      nearBlackPerimeterCount++;
      seedCoords.push(y * width + x);
    }
  };

  for (let x = rMinX; x <= rMaxX; x++) {
    checkPerimeterPixel(x, rMinY);
    if (rMaxY !== rMinY) checkPerimeterPixel(x, rMaxY);
  }
  for (let y = rMinY + 1; y < rMaxY; y++) {
    checkPerimeterPixel(rMinX, y);
    if (rMaxX !== rMinX) checkPerimeterPixel(rMaxX, y);
  }

  if (!perimeterCount || (nearBlackPerimeterCount / perimeterCount) < 0.85) {
    return { modified: false, minX: rMinX, minY: rMinY, maxX: rMaxX, maxY: rMaxY, removedCount: 0 };
  }

  const visited = new Uint8Array(width * height);
  const queue = new Int32Array(regW * regH);
  let head = 0;
  let tail = 0;

  for (const p of seedCoords) {
    if (!visited[p]) {
      visited[p] = 1;
      queue[tail++] = p;
    }
  }

  let removedCount = 0;
  while (head < tail) {
    const p = queue[head++];
    removedCount++;
    const px = p % width;
    const py = (p - px) / width;

    const tryEnqueue = (nx, ny) => {
      if (nx < rMinX || nx > rMaxX || ny < rMinY || ny > rMaxY) return;
      const np = ny * width + nx;
      if (visited[np]) return;
      const nIdx = np * 4;
      if (pixels[nIdx + 3] >= 128 && isNearBlackPixel(pixels[nIdx], pixels[nIdx + 1], pixels[nIdx + 2], 46, 22)) {
        visited[np] = 1;
        queue[tail++] = np;
      }
    };

    tryEnqueue(px - 1, py);
    tryEnqueue(px + 1, py);
    tryEnqueue(px, py - 1);
    tryEnqueue(px, py + 1);
  }

  const regPixels = regW * regH;
  if (removedCount < regPixels * 0.10 || removedCount > regPixels * 0.88) {
    return { modified: false, minX: rMinX, minY: rMinY, maxX: rMaxX, maxY: rMaxY, removedCount: 0 };
  }

  let remMinX = rMaxX;
  let remMinY = rMaxY;
  let remMaxX = rMinX - 1;
  let remMaxY = rMinY - 1;
  let brightInteriorCount = 0;
  let remainingCount = 0;

  for (let y = rMinY; y <= rMaxY; y++) {
    for (let x = rMinX; x <= rMaxX; x++) {
      const p = y * width + x;
      if (visited[p]) continue;
      const idx = p * 4;
      if (pixels[idx + 3] < 48) continue;
      remainingCount++;
      if (x < remMinX) remMinX = x;
      if (x > remMaxX) remMaxX = x;
      if (y < remMinY) remMinY = y;
      if (y > remMaxY) remMaxY = y;
      const maxC = Math.max(pixels[idx], pixels[idx + 1], pixels[idx + 2]);
      if (maxC > 55) brightInteriorCount++;
    }
  }

  if (
    remMaxX <= remMinX ||
    remMaxY <= remMinY ||
    brightInteriorCount < Math.max(16, remainingCount * 0.15)
  ) {
    return { modified: false, minX: rMinX, minY: rMinY, maxX: rMaxX, maxY: rMaxY, removedCount: 0 };
  }

  // Peel up to 2 rings of dark neutral JPEG anti-alias halo directly touching the removed black border
  let frontier = [];
  for (let i = 0; i < tail; i++) {
    frontier.push(queue[i]);
  }
  for (let pass = 0; pass < 2 && frontier.length > 0; pass++) {
    const nextFrontier = [];
    for (const p of frontier) {
      const px = p % width;
      const py = (p - px) / width;
      const neighbors = [
        [px - 1, py],
        [px + 1, py],
        [px, py - 1],
        [px, py + 1]
      ];
      for (const [nx, ny] of neighbors) {
        if (nx < rMinX || nx > rMaxX || ny < rMinY || ny > rMaxY) continue;
        const np = ny * width + nx;
        if (visited[np]) continue;
        const nIdx = np * 4;
        if (pixels[nIdx + 3] >= 32 && isNearBlackPixel(pixels[nIdx], pixels[nIdx + 1], pixels[nIdx + 2], 115, 24)) {
          visited[np] = 1;
          nextFrontier.push(np);
          removedCount++;
        }
      }
    }
    frontier = nextFrontier;
  }

  let outMinX = rMaxX;
  let outMinY = rMaxY;
  let outMaxX = rMinX - 1;
  let outMaxY = rMinY - 1;

  for (let y = rMinY; y <= rMaxY; y++) {
    for (let x = rMinX; x <= rMaxX; x++) {
      const p = y * width + x;
      const idx = p * 4;
      if (visited[p]) {
        pixels[idx + 3] = 0;
        continue;
      }
      if (pixels[idx + 3] > 48) {
        if (x < outMinX) outMinX = x;
        if (x > outMaxX) outMaxX = x;
        if (y < outMinY) outMinY = y;
        if (y > outMaxY) outMaxY = y;
      }
    }
  }

  if (outMaxX <= outMinX || outMaxY <= outMinY) {
    outMinX = remMinX;
    outMaxX = remMaxX;
    outMinY = remMinY;
    outMaxY = remMaxY;
  }

  return {
    modified: true,
    removedCount,
    minX: outMinX,
    minY: outMinY,
    maxX: outMaxX,
    maxY: outMaxY
  };
}

export function stripUniformOuterBackground(pixels, width, height, region = null) {
  const rMinX = region ? Math.max(0, region.minX) : 0;
  const rMinY = region ? Math.max(0, region.minY) : 0;
  const rMaxX = region ? Math.min(width - 1, region.maxX) : (width - 1);
  const rMaxY = region ? Math.min(height - 1, region.maxY) : (height - 1);
  const regW = rMaxX - rMinX + 1;
  const regH = rMaxY - rMinY + 1;

  if (regW < 16 || regH < 16) {
    return { modified: false, minX: rMinX, minY: rMinY, maxX: rMaxX, maxY: rMaxY, removedCount: 0 };
  }

  const corners = [
    [rMinX, rMinY],
    [rMaxX, rMinY],
    [rMinX, rMaxY],
    [rMaxX, rMaxY]
  ];
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  for (const [cx, cy] of corners) {
    const idx = (cy * width + cx) * 4;
    if (pixels[idx + 3] < 200) {
      return { modified: false, minX: rMinX, minY: rMinY, maxX: rMaxX, maxY: rMaxY, removedCount: 0 };
    }
    sumR += pixels[idx];
    sumG += pixels[idx + 1];
    sumB += pixels[idx + 2];
  }

  const avgR = Math.round(sumR / 4);
  const avgG = Math.round(sumG / 4);
  const avgB = Math.round(sumB / 4);
  let cornerMaxDiff = 0;
  for (const [cx, cy] of corners) {
    const idx = (cy * width + cx) * 4;
    const diff = Math.max(
      Math.abs(pixels[idx] - avgR),
      Math.abs(pixels[idx + 1] - avgG),
      Math.abs(pixels[idx + 2] - avgB)
    );
    if (diff > cornerMaxDiff) cornerMaxDiff = diff;
  }
  if (cornerMaxDiff > 22) {
    return { modified: false, minX: rMinX, minY: rMinY, maxX: rMaxX, maxY: rMaxY, removedCount: 0 };
  }

  const isNearWhiteBg = Math.min(avgR, avgG, avgB) >= 220;
  const globalTol = isNearWhiteBg ? 18 : 26;
  const localStepTol = isNearWhiteBg ? 14 : 20;

  let perimeterCount = 0;
  let matchingPerimeterCount = 0;
  const seedCoords = [];

  const matchesBgGlobal = (idx) => {
    if (pixels[idx + 3] < 128) return false;
    return (
      Math.abs(pixels[idx] - avgR) <= globalTol &&
      Math.abs(pixels[idx + 1] - avgG) <= globalTol &&
      Math.abs(pixels[idx + 2] - avgB) <= globalTol
    );
  };

  const checkPerimeterPixel = (x, y) => {
    perimeterCount++;
    const idx = (y * width + x) * 4;
    if (pixels[idx + 3] >= 200 && matchesBgGlobal(idx)) {
      matchingPerimeterCount++;
      seedCoords.push(y * width + x);
    }
  };

  for (let x = rMinX; x <= rMaxX; x++) {
    checkPerimeterPixel(x, rMinY);
    if (rMaxY !== rMinY) checkPerimeterPixel(x, rMaxY);
  }
  for (let y = rMinY + 1; y < rMaxY; y++) {
    checkPerimeterPixel(rMinX, y);
    if (rMaxX !== rMinX) checkPerimeterPixel(rMaxX, y);
  }

  if (!perimeterCount || (matchingPerimeterCount / perimeterCount) < 0.85) {
    return { modified: false, minX: rMinX, minY: rMinY, maxX: rMaxX, maxY: rMaxY, removedCount: 0 };
  }

  const visited = new Uint8Array(width * height);
  const queue = new Int32Array(regW * regH);
  let head = 0;
  let tail = 0;

  for (const p of seedCoords) {
    if (!visited[p]) {
      visited[p] = 1;
      queue[tail++] = p;
    }
  }

  let removedCount = 0;
  while (head < tail) {
    const p = queue[head++];
    removedCount++;
    const pIdx = p * 4;
    const pr = pixels[pIdx];
    const pg = pixels[pIdx + 1];
    const pb = pixels[pIdx + 2];
    const px = p % width;
    const py = (p - px) / width;

    const tryEnqueue = (nx, ny) => {
      if (nx < rMinX || nx > rMaxX || ny < rMinY || ny > rMaxY) return;
      const np = ny * width + nx;
      if (visited[np]) return;
      const nIdx = np * 4;
      if (!matchesBgGlobal(nIdx)) return;
      if (
        Math.abs(pixels[nIdx] - pr) <= localStepTol &&
        Math.abs(pixels[nIdx + 1] - pg) <= localStepTol &&
        Math.abs(pixels[nIdx + 2] - pb) <= localStepTol
      ) {
        visited[np] = 1;
        queue[tail++] = np;
      }
    };

    tryEnqueue(px - 1, py);
    tryEnqueue(px + 1, py);
    tryEnqueue(px, py - 1);
    tryEnqueue(px, py + 1);
  }

  const regPixels = regW * regH;
  if (removedCount < regPixels * 0.08 || removedCount > regPixels * 0.88) {
    return { modified: false, minX: rMinX, minY: rMinY, maxX: rMaxX, maxY: rMaxY, removedCount: 0 };
  }

  let remMinX = rMaxX;
  let remMinY = rMaxY;
  let remMaxX = rMinX - 1;
  let remMaxY = rMinY - 1;
  let distinctInteriorCount = 0;
  let remainingCount = 0;

  for (let y = rMinY; y <= rMaxY; y++) {
    for (let x = rMinX; x <= rMaxX; x++) {
      const p = y * width + x;
      if (visited[p]) continue;
      const idx = p * 4;
      if (pixels[idx + 3] < 48) continue;
      remainingCount++;
      if (x < remMinX) remMinX = x;
      if (x > remMaxX) remMaxX = x;
      if (y < remMinY) remMinY = y;
      if (y > remMaxY) remMaxY = y;
      const distFromBg = Math.max(
        Math.abs(pixels[idx] - avgR),
        Math.abs(pixels[idx + 1] - avgG),
        Math.abs(pixels[idx + 2] - avgB)
      );
      if (distFromBg > 42) distinctInteriorCount++;
    }
  }

  if (
    remMaxX <= remMinX ||
    remMaxY <= remMinY ||
    distinctInteriorCount < Math.max(16, remainingCount * 0.15)
  ) {
    return { modified: false, minX: rMinX, minY: rMinY, maxX: rMaxX, maxY: rMaxY, removedCount: 0 };
  }

  // Peel up to 2 rings of anti-alias edge halo close to the uniform outer background
  const haloTol = isNearWhiteBg ? 46 : 52;
  let frontier = [];
  for (let i = 0; i < tail; i++) {
    frontier.push(queue[i]);
  }
  for (let pass = 0; pass < 2 && frontier.length > 0; pass++) {
    const nextFrontier = [];
    for (const p of frontier) {
      const px = p % width;
      const py = (p - px) / width;
      const neighbors = [
        [px - 1, py],
        [px + 1, py],
        [px, py - 1],
        [px, py + 1]
      ];
      for (const [nx, ny] of neighbors) {
        if (nx < rMinX || nx > rMaxX || ny < rMinY || ny > rMaxY) continue;
        const np = ny * width + nx;
        if (visited[np]) continue;
        const nIdx = np * 4;
        if (
          pixels[nIdx + 3] >= 32 &&
          Math.abs(pixels[nIdx] - avgR) <= haloTol &&
          Math.abs(pixels[nIdx + 1] - avgG) <= haloTol &&
          Math.abs(pixels[nIdx + 2] - avgB) <= haloTol
        ) {
          visited[np] = 1;
          nextFrontier.push(np);
          removedCount++;
        }
      }
    }
    frontier = nextFrontier;
  }

  let outMinX = rMaxX;
  let outMinY = rMaxY;
  let outMaxX = rMinX - 1;
  let outMaxY = rMinY - 1;

  for (let y = rMinY; y <= rMaxY; y++) {
    for (let x = rMinX; x <= rMaxX; x++) {
      const p = y * width + x;
      const idx = p * 4;
      if (visited[p]) {
        pixels[idx + 3] = 0;
        continue;
      }
      if (pixels[idx + 3] > 48) {
        if (x < outMinX) outMinX = x;
        if (x > outMaxX) outMaxX = x;
        if (y < outMinY) outMinY = y;
        if (y > outMaxY) outMaxY = y;
      }
    }
  }

  if (outMaxX <= outMinX || outMaxY <= outMinY) {
    outMinX = remMinX;
    outMaxX = remMaxX;
    outMinY = remMinY;
    outMaxY = remMaxY;
  }

  return {
    modified: true,
    removedCount,
    minX: outMinX,
    minY: outMinY,
    maxX: outMaxX,
    maxY: outMaxY
  };
}

export function computeTrimmedSquareRect(bounds, maxWidth = 640, circularIcon = false) {
  const trimW = Math.max(1, bounds.maxX - bounds.minX + 1);
  const trimH = Math.max(1, bounds.maxY - bounds.minY + 1);
  const baseSide = Math.max(trimW, trimH);
  const pad = circularIcon ? 0 : Math.max(2, Math.round(baseSide * 0.02));
  const sqSide = baseSide + pad * 2;
  const scaleOut = sqSide > maxWidth ? (maxWidth / sqSide) : 1;
  const outSize = Math.max(1, Math.round(sqSide * scaleOut));
  const drawW = Math.max(1, Math.round(trimW * scaleOut));
  const drawH = Math.max(1, Math.round(trimH * scaleOut));
  const dx = Math.round((outSize - drawW) / 2);
  const dy = Math.round((outSize - drawH) / 2);

  return { trimW, trimH, outSize, drawW, drawH, dx, dy };
}
