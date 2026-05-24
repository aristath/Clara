export const WIDTH = 800;
export const HEIGHT = 480;
export const FRAME_PIXELS = WIDTH * HEIGHT;
export const X_ALIGNMENT = 8;

export function rgbToGray4(rgb, width = WIDTH, height = HEIGHT) {
  const expected = width * height * 3;
  if (!Buffer.isBuffer(rgb) && !(rgb instanceof Uint8Array)) {
    throw new Error('rgb must be a Buffer or Uint8Array');
  }
  if (rgb.length !== expected) {
    throw new Error(`rgb buffer must be exactly ${expected} bytes`);
  }

  const gray = Buffer.alloc(width * height);
  for (let source = 0, target = 0; target < gray.length; source += 3, target += 1) {
    gray[target] = luminanceToGray4(rgb[source], rgb[source + 1], rgb[source + 2]);
  }
  return gray;
}

export function luminanceToGray4(red, green, blue) {
  const luminance = (red * 299 + green * 587 + blue * 114) / 1000;
  if (luminance >= 224) return 0;
  if (luminance >= 160) return 1;
  if (luminance >= 96) return 2;
  return 3;
}

export function countChangedPixels(previous, current) {
  if (!previous) return current.length;
  validateSameSize(previous, current);
  let changed = 0;
  for (let index = 0; index < current.length; index += 1) {
    if (previous[index] !== current[index]) changed += 1;
  }
  return changed;
}

export function dirtyRects(previous, current, width = WIDTH, height = HEIGHT) {
  validateFrame(current, width, height);
  if (!previous) return [{ x: 0, y: 0, width, height }];
  validateFrame(previous, width, height);

  const rects = [];
  let activeRects = [];

  for (let y = 0; y < height; y += 1) {
    const offset = y * width;
    const rowSpans = [];

    let x = 0;
    while (x < width) {
      while (x < width && previous[offset + x] === current[offset + x]) x += 1;
      if (x >= width) break;
      const left = x;
      while (x < width && previous[offset + x] !== current[offset + x]) x += 1;
      const aligned = alignHorizontalSpan(left, x, width);
      const last = rowSpans[rowSpans.length - 1];
      if (last && rangesOverlapOrTouch(last.x, last.x + last.width, aligned.x, aligned.x + aligned.width)) {
        const mergedLeft = Math.min(last.x, aligned.x);
        const mergedRight = Math.max(last.x + last.width, aligned.x + aligned.width);
        last.x = mergedLeft;
        last.width = mergedRight - mergedLeft;
      } else {
        rowSpans.push({ x: aligned.x, width: aligned.width });
      }
    }

    if (rowSpans.length === 0) {
      rects.push(...activeRects);
      activeRects = [];
      continue;
    }

    const nextActive = [];
    const used = new Set();
    for (const span of rowSpans) {
      const activeIndex = activeRects.findIndex((rect, index) => {
        if (used.has(index)) return false;
        return rangesOverlapOrTouch(rect.x, rect.x + rect.width, span.x, span.x + span.width);
      });
      if (activeIndex === -1) {
        nextActive.push({ x: span.x, y, width: span.width, height: 1 });
        continue;
      }
      used.add(activeIndex);
      const rect = activeRects[activeIndex];
      const mergedLeft = Math.min(rect.x, span.x);
      const mergedRight = Math.max(rect.x + rect.width, span.x + span.width);
      nextActive.push({
        x: mergedLeft,
        y: rect.y,
        width: mergedRight - mergedLeft,
        height: rect.height + 1,
      });
    }
    for (let index = 0; index < activeRects.length; index += 1) {
      if (!used.has(index)) rects.push(activeRects[index]);
    }
    activeRects = nextActive;
  }

  rects.push(...activeRects);
  return rects;
}

export function extractRect(frame, rect, width = WIDTH, height = HEIGHT) {
  validateFrame(frame, width, height);
  validateRect(rect, width, height);

  const output = Buffer.alloc(rect.width * rect.height);
  for (let row = 0; row < rect.height; row += 1) {
    const sourceStart = (rect.y + row) * width + rect.x;
    const targetStart = row * rect.width;
    frame.copy(output, targetStart, sourceStart, sourceStart + rect.width);
  }
  return output;
}

export function rectPayloads(frame, rects, width = WIDTH, height = HEIGHT) {
  return rects.map((rect) => ({
    ...rect,
    gray4: extractRect(frame, rect, width, height).toString('base64'),
  }));
}

function alignHorizontalSpan(left, rightExclusive, width) {
  const x = Math.max(0, Math.floor(left / X_ALIGNMENT) * X_ALIGNMENT);
  const alignedRight = Math.min(width, Math.ceil(rightExclusive / X_ALIGNMENT) * X_ALIGNMENT);
  return { x, width: alignedRight - x };
}

function rangesOverlapOrTouch(leftA, rightA, leftB, rightB) {
  return leftA <= rightB && leftB <= rightA;
}

function validateSameSize(previous, current) {
  if (previous.length !== current.length) {
    throw new Error('frames must have the same size');
  }
}

function validateFrame(frame, width, height) {
  if (!Buffer.isBuffer(frame) && !(frame instanceof Uint8Array)) {
    throw new Error('frame must be a Buffer or Uint8Array');
  }
  const expected = width * height;
  if (frame.length !== expected) {
    throw new Error(`frame must be exactly ${expected} bytes`);
  }
}

function validateRect(rect, width, height) {
  for (const field of ['x', 'y', 'width', 'height']) {
    if (!Number.isInteger(rect[field]) || rect[field] < 0) {
      throw new Error(`rect.${field} must be a non-negative integer`);
    }
  }
  if (rect.x % X_ALIGNMENT !== 0 || rect.width % X_ALIGNMENT !== 0) {
    throw new Error(`rect x and width must be aligned to ${X_ALIGNMENT} pixels`);
  }
  if (rect.x + rect.width > width || rect.y + rect.height > height) {
    throw new Error('rect must fit inside the frame');
  }
}
