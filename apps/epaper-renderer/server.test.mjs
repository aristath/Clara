import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDocument,
  FRAMEBUFFER_BYTES,
  HEIGHT,
  PALETTE,
  rgbToFramebuffer,
  WIDTH,
} from './server.mjs';

test('wraps a body in a 400x600 document', () => {
  const document = buildDocument({ body: '<h1>Hello</h1>' });
  assert.match(document, new RegExp(`width: ${WIDTH}px`));
  assert.match(document, new RegExp(`height: ${HEIGHT}px`));
  assert.match(document, /<body><h1>Hello<\/h1><\/body>/);
});

test('keeps full HTML documents unchanged', () => {
  const html = '<!doctype html><html><body>ready</body></html>';
  assert.equal(buildDocument({ html }), html);
});

test('maps exact palette colors to framebuffer indices', () => {
  const rgb = Buffer.alloc(FRAMEBUFFER_BYTES * 3, 255);
  for (const color of PALETTE) {
    const offset = color.index * 3;
    rgb[offset] = color.rgb[0];
    rgb[offset + 1] = color.rgb[1];
    rgb[offset + 2] = color.rgb[2];
  }
  const framebuffer = rgbToFramebuffer(rgb);
  for (const color of PALETTE) {
    assert.equal(framebuffer[color.index], color.index);
  }
});

test('rejects wrong rgb buffer sizes', () => {
  assert.throws(() => rgbToFramebuffer(Buffer.alloc(3)), /exactly/);
});
