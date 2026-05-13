/**
Run with `node assets/images/clara/emotional-grids-server.mjs`
*/
import { createServer } from 'node:http';
import { copyFile, readFile, writeFile, stat } from 'node:fs/promises';
import { extname, join, normalize, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = fileURLToPath(new URL('.', import.meta.url));
const PORT = Number(process.argv[2]) || 9876;
const JSON_FILE = join(DIR, 'emotional-grids.json');

const MIME = {
  '.html': 'text/html',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.css': 'text/css',
  '.js': 'application/javascript',
};

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

function safeFilePath(pathname) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const normalizedPath = normalize(decodedPath).replace(/^(\.\.[/\\])+/, '');
  const requestedPath = join(DIR, normalizedPath);
  const rel = relative(DIR, requestedPath);
  if (rel.startsWith('..') || rel === '' || rel.includes(`..${'\u005c'}`)) {
    return null;
  }
  return requestedPath;
}

function validateGridJson(payload) {
  if (!payload || typeof payload !== 'object') return 'Payload must be a JSON object';
  if (!Array.isArray(payload.items)) return 'Payload must include an items array';

  for (const [itemIndex, item] of payload.items.entries()) {
    if (!item || typeof item !== 'object') return `Item ${itemIndex} must be an object`;
    if (typeof item.file !== 'string' || !item.file.endsWith('.png')) {
      return `Item ${itemIndex} must have a PNG file name`;
    }
    if (!Array.isArray(item.values)) return `${item.file} must include a values array`;

    for (const [valueIndex, band] of item.values.entries()) {
      if (!band || typeof band !== 'object') return `${item.file} value ${valueIndex} must be an object`;
      for (const key of ['value', 'x1', 'y1', 'w', 'h', 'offset_x', 'offset_y']) {
        if (!Number.isInteger(band[key])) return `${item.file} value ${valueIndex} has invalid ${key}`;
      }
      if (band.top_whiteout != null && !Number.isInteger(band.top_whiteout)) {
        return `${item.file} value ${valueIndex} has invalid top_whiteout`;
      }
      if (band.left_whiteout != null && !Number.isInteger(band.left_whiteout)) {
        return `${item.file} value ${valueIndex} has invalid left_whiteout`;
      }
      if (band.value < 0 || band.value > 100) return `${item.file} value ${valueIndex} percent is out of range`;
      if (band.w < 1 || band.h < 1) return `${item.file} value ${valueIndex} size must be positive`;
      if (band.top_whiteout != null && (band.top_whiteout < 0 || band.top_whiteout > 40)) {
        return `${item.file} value ${valueIndex} top_whiteout is out of range`;
      }
      if (band.left_whiteout != null && (band.left_whiteout < 0 || band.left_whiteout > 40)) {
        return `${item.file} value ${valueIndex} left_whiteout is out of range`;
      }
    }
  }

  return null;
}

createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const filePath = safeFilePath(url.pathname);
  if (!filePath) {
    sendText(res, 403, 'Forbidden');
    return;
  }
  const ext = extname(filePath).toLowerCase();

  if (req.method === 'PUT') {
    if (url.pathname !== '/emotional-grids.json') {
      sendJson(res, 403, { ok: false, error: 'Only /emotional-grids.json can be saved' });
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');

    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch (error) {
      sendJson(res, 400, { ok: false, error: `Invalid JSON: ${error.message}` });
      return;
    }

    const validationError = validateGridJson(parsed);
    if (validationError) {
      sendJson(res, 400, { ok: false, error: validationError });
      return;
    }

    const backupPath = join(DIR, `emotional-grids.${new Date().toISOString().replace(/[:.]/g, '-')}.bak.json`);
    try {
      await copyFile(JSON_FILE, backupPath);
    } catch {
      // The first save may create the file; validation above still protects the write.
    }

    await writeFile(JSON_FILE, `${JSON.stringify(parsed, null, 2)}\n`);
    sendJson(res, 200, { ok: true, path: JSON_FILE, backup: backupPath });
    return;
  }

  if (req.method !== 'GET') {
    res.writeHead(405);
    res.end('Method not allowed');
    return;
  }

  try {
    const stats = await stat(filePath);
    if (!stats.isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const data = await readFile(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
}).listen(PORT, () => {
  console.log(`emotional-grids editor → http://localhost:${PORT}/emotional-grids.html`);
});
