import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HEIGHT,
  WIDTH,
  countChangedPixels,
  dirtyRects,
  extractRect,
  luminanceToGray4,
  rectPayloads,
  rgbToGray4,
} from './epaper-diff.mjs';

test('quantizes RGB to four e-paper gray levels', () => {
  const rgb = Buffer.from([
    255, 255, 255,
    200, 200, 200,
    120, 120, 120,
    0, 0, 0,
  ]);
  assert.deepEqual([...rgbToGray4(rgb, 4, 1)], [0, 1, 2, 3]);
  assert.equal(luminanceToGray4(255, 255, 255), 0);
  assert.equal(luminanceToGray4(0, 0, 0), 3);
});

test('first frame is one full dirty rect without requiring a full refresh mode', () => {
  const frame = Buffer.alloc(WIDTH * HEIGHT, 0);
  assert.deepEqual(dirtyRects(null, frame), [{ x: 0, y: 0, width: WIDTH, height: HEIGHT }]);
});

test('finds changed rows and aligns x coordinates for the panel byte layout', () => {
  const previous = Buffer.alloc(WIDTH * HEIGHT, 0);
  const current = Buffer.from(previous);

  current[10 * WIDTH + 13] = 3;
  current[11 * WIDTH + 14] = 3;

  assert.deepEqual(dirtyRects(previous, current), [{ x: 8, y: 10, width: 8, height: 2 }]);
  assert.equal(countChangedPixels(previous, current), 2);
});

test('splits separate changed areas based on actual framebuffer differences', () => {
  const previous = Buffer.alloc(WIDTH * HEIGHT, 0);
  const current = Buffer.from(previous);

  current[20 * WIDTH + 10] = 1;
  current[20 * WIDTH + 200] = 2;

  assert.deepEqual(dirtyRects(previous, current), [
    { x: 8, y: 20, width: 8, height: 1 },
    { x: 200, y: 20, width: 8, height: 1 },
  ]);
});

test('extracts changed rect payloads as gray4 data', () => {
  const frame = Buffer.alloc(WIDTH * HEIGHT, 0);
  frame[5 * WIDTH + 8] = 3;
  const rect = { x: 8, y: 5, width: 8, height: 1 };

  assert.deepEqual([...extractRect(frame, rect)], [3, 0, 0, 0, 0, 0, 0, 0]);
  const [payload] = rectPayloads(frame, [rect]);
  assert.equal(payload.gray4, Buffer.from([3, 0, 0, 0, 0, 0, 0, 0]).toString('base64'));
});
