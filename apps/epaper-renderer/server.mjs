#!/usr/bin/env node
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import sharp from 'sharp';

export const WIDTH = 400;
export const HEIGHT = 600;
export const FRAMEBUFFER_BYTES = WIDTH * HEIGHT;

export const PALETTE = [
  { index: 0, name: 'black', rgb: [0, 0, 0] },
  { index: 1, name: 'white', rgb: [255, 255, 255] },
  { index: 2, name: 'green', rgb: [0, 255, 0] },
  { index: 3, name: 'blue', rgb: [0, 0, 255] },
  { index: 4, name: 'red', rgb: [255, 0, 0] },
  { index: 5, name: 'yellow', rgb: [255, 255, 0] },
];

const HOST = process.env.CLARA_EPAPER_RENDERER_HOST || '127.0.0.1';
const PORT = Number(process.env.CLARA_EPAPER_RENDERER_PORT || 2749);
const EPAPER_FRAMEBUFFER_URL = process.env.CLARA_EPAPER_FRAMEBUFFER_URL || process.env.CLARA_EPAPER_URL || 'http://127.0.0.1:2748/framebuffer';
const EPAPER_IMAGE_URL = process.env.CLARA_EPAPER_IMAGE_URL || imageUrlFromFramebufferUrl(EPAPER_FRAMEBUFFER_URL);
const CHROMIUM_CANDIDATES = [
  process.env.CLARA_EPAPER_CHROMIUM,
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].filter(Boolean);

function imageUrlFromFramebufferUrl(value) {
  try {
    const url = new URL(value);
    if (url.pathname.endsWith('/framebuffer')) {
      url.pathname = url.pathname.slice(0, -'/framebuffer'.length) + '/image';
      return url.toString();
    }
  } catch {
    // Fall through to the default local adapter URL.
  }
  return 'http://127.0.0.1:2748/image';
}

export function chromiumExecutable() {
  const found = CHROMIUM_CANDIDATES.find((candidate) => existsSync(candidate));
  if (!found) throw new Error(`Chromium executable not found. Set CLARA_EPAPER_CHROMIUM.`);
  return found;
}

export function buildDocument(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('payload must be a JSON object');
  }
  const html = stringField(input, 'html');
  const body = stringField(input, 'body');
  const css = stringField(input, 'css') || '';
  if (!html && !body) throw new Error('payload must include html or body');
  if (html && isFullDocument(html)) return html;
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${WIDTH}, height=${HEIGHT}, initial-scale=1">
<style>
  :root {
    color-scheme: light;
    background: white;
  }
  html,
  body {
    width: ${WIDTH}px;
    height: ${HEIGHT}px;
    margin: 0;
    overflow: hidden;
    background: white;
  }
  body {
    box-sizing: border-box;
    font-family: system-ui, sans-serif;
    color: black;
  }
  *,
  *::before,
  *::after {
    box-sizing: border-box;
  }
${css}
</style>
</head>
<body>${html || body}</body>
</html>`;
}

function isFullDocument(value) {
  return /^\s*(<!doctype\s+html|<html[\s>])/i.test(value);
}

function stringField(input, field) {
  const value = input[field];
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  return value;
}

function waitUntil(input) {
  const value = input.waitUntil ?? 'load';
  if (value === 'domcontentloaded' || value === 'load' || value === 'networkidle') {
    return value;
  }
  throw new Error('waitUntil must be domcontentloaded, load, or networkidle');
}

export async function renderHtmlToPng(input) {
  const browser = await chromium.launch({
    executablePath: chromiumExecutable(),
    headless: true,
    timeout: 0,
    args: ['--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage({
      viewport: { width: WIDTH, height: HEIGHT },
      deviceScaleFactor: 1,
      colorScheme: 'light',
    });
    page.setDefaultTimeout(0);
    page.setDefaultNavigationTimeout(0);
    await page.setContent(buildDocument(input), { waitUntil: waitUntil(input), timeout: 0 });
    await page.evaluate(() => document.fonts?.ready);
    return await page.screenshot({
      type: 'png',
      clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT },
      scale: 'css',
      animations: 'disabled',
    });
  } finally {
    await browser.close();
  }
}

export async function pngToFramebuffer(png) {
  const { data, info } = await sharp(png)
    .resize(WIDTH, HEIGHT, { fit: 'fill' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.width !== WIDTH || info.height !== HEIGHT || info.channels !== 3) {
    throw new Error(`unexpected raw image shape ${info.width}x${info.height}x${info.channels}`);
  }
  return rgbToFramebuffer(data);
}

export function rgbToFramebuffer(rgb) {
  if (rgb.length !== FRAMEBUFFER_BYTES * 3) {
    throw new Error(`rgb buffer must be exactly ${FRAMEBUFFER_BYTES * 3} bytes`);
  }
  const framebuffer = Buffer.alloc(FRAMEBUFFER_BYTES);
  for (let source = 0, target = 0; target < FRAMEBUFFER_BYTES; source += 3, target += 1) {
    framebuffer[target] = nearestPaletteIndex(rgb[source], rgb[source + 1], rgb[source + 2]);
  }
  return framebuffer;
}

function nearestPaletteIndex(red, green, blue) {
  let best = PALETTE[0];
  let bestDistance = Infinity;
  for (const color of PALETTE) {
    const [cr, cg, cb] = color.rgb;
    const distance = ((red - cr) ** 2) + ((green - cg) ** 2) + ((blue - cb) ** 2);
    if (distance < bestDistance) {
      best = color;
      bestDistance = distance;
    }
  }
  return best.index;
}

export async function renderToFramebuffer(input) {
  return await pngToFramebuffer(await renderHtmlToPng(input));
}

export async function displayFramebuffer(framebuffer) {
  const response = await fetch(EPAPER_FRAMEBUFFER_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: framebuffer,
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`e-paper framebuffer POST failed: HTTP ${response.status}: ${detail}`);
  }
  return await response.json();
}

export async function displayPng(png) {
  const response = await fetch(EPAPER_IMAGE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: png,
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`e-paper image POST failed: HTTP ${response.status}: ${detail}`);
  }
  return await response.json();
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

async function readJson(request) {
  const body = await readBody(request);
  if (body.length === 0) return {};
  return JSON.parse(body.toString('utf-8'));
}

function writeJson(response, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': body.length,
  });
  response.end(body);
}

function writeBinary(response, status, contentType, body) {
  response.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': body.length,
  });
  response.end(body);
}

async function handle(request, response) {
  try {
    const url = new URL(request.url, `http://${request.headers.host || `${HOST}:${PORT}`}`);
    if (request.method === 'GET' && url.pathname === '/health') {
      writeJson(response, 200, {
        ok: true,
        width: WIDTH,
        height: HEIGHT,
        framebufferBytes: FRAMEBUFFER_BYTES,
        chromium: chromiumExecutable(),
        epaperFramebufferUrl: EPAPER_FRAMEBUFFER_URL,
        epaperImageUrl: EPAPER_IMAGE_URL,
        palette: Object.fromEntries(PALETTE.map((color) => [color.index, color.name])),
      });
      return;
    }

    if (request.method !== 'POST') {
      writeJson(response, 404, { ok: false, error: 'not found' });
      return;
    }

    if (url.pathname === '/render.png') {
      writeBinary(response, 200, 'image/png', await renderHtmlToPng(await readJson(request)));
      return;
    }

    if (url.pathname === '/framebuffer') {
      writeBinary(response, 200, 'application/octet-stream', await renderToFramebuffer(await readJson(request)));
      return;
    }

    if (url.pathname === '/display') {
      const png = await renderHtmlToPng(await readJson(request));
      writeJson(response, 200, { ok: true, epaper: await displayPng(png) });
      return;
    }

    writeJson(response, 404, { ok: false, error: 'not found' });
  } catch (error) {
    writeJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

export function createRendererServer() {
  return createServer((request, response) => {
    void handle(request, response);
  });
}

export function main() {
  const server = createRendererServer();
  server.listen(PORT, HOST, () => {
    console.log(`clara-epaper-renderer listening on http://${HOST}:${PORT}`);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
