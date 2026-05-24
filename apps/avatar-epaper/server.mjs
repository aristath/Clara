/**
 * Clara Avatar e-paper — Server
 *
 * Run with: node server.mjs
 *
 * Keeps the existing avatar HTTP API, renders the browser view headlessly,
 * diffs 4-gray screenshots, and sends changed rectangles to the 4.26" panel.
 */
import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEpaperCaptureLoop } from './capture-loop.mjs';

const DIR = fileURLToPath(new URL('.', import.meta.url));
const CONFIG_PATH = join(DIR, 'config.json');



function failConfig(message) {
  console.error(`Invalid config.json: ${message}`);
  process.exit(1);
}

function requirePort(name, value) {
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    failConfig(`${name} must be an integer port from 0 to 65535`);
  }
  return value;
}

function requireNumber(name, value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    failConfig(`${name} must be a finite number`);
  }
  return value;
}

function requireBoolean(name, value) {
  if (typeof value !== 'boolean') failConfig(`${name} must be a boolean`);
  return value;
}

function requireString(name, value) {
  if (typeof value !== 'string' || value.length === 0) {
    failConfig(`${name} must be a non-empty string`);
  }
  return value;
}

function requireNumberRange(name, value) {
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    typeof value[0] !== 'number' ||
    typeof value[1] !== 'number' ||
    !Number.isFinite(value[0]) ||
    !Number.isFinite(value[1])
  ) {
    failConfig(`${name} must be a two-number array`);
  }
  return value;
}

function requireField(name, value) {
  if (value === undefined || value === null) {
    failConfig(`Missing required field: ${name}`);
  }
  return value;
}

function validateConfig(rawConfig) {
  const config = {};

  config.port = requirePort('port', requireField('port', rawConfig.port));
  config.host = requireString('host', requireField('host', rawConfig.host));
  config.theme = requireString('theme', requireField('theme', rawConfig.theme));
  if (!/^[a-zA-Z0-9_-]+$/.test(config.theme)) {
    failConfig('theme must be a safe path segment');
  }
  config.maskColor = requireString('maskColor', requireField('maskColor', rawConfig.maskColor));

  config.switchMs = requireNumber('switchMs', requireField('switchMs', rawConfig.switchMs));
  config.switchTimingFunction = String(requireField('switchTimingFunction', rawConfig.switchTimingFunction));
  config.switchSplicePixels = requireNumberRange('switchSplicePixels', requireField('switchSplicePixels', rawConfig.switchSplicePixels));
  config.snapScrollMs = requireNumber('snapScrollMs', requireField('snapScrollMs', rawConfig.snapScrollMs));
  config.snapTimingFunction = String(requireField('snapTimingFunction', rawConfig.snapTimingFunction));
  config.snapHoldMs = requireNumber('snapHoldMs', requireField('snapHoldMs', rawConfig.snapHoldMs));
  config.pollIntervalMs = requireNumber('pollIntervalMs', requireField('pollIntervalMs', rawConfig.pollIntervalMs));
  config.glitchIntervalMs = requireNumberRange('glitchIntervalMs', requireField('glitchIntervalMs', rawConfig.glitchIntervalMs));
  config.glitchEnabled = requireBoolean('glitchEnabled', requireField('glitchEnabled', rawConfig.glitchEnabled));
  config.glitchDurationMs = requireNumberRange('glitchDurationMs', requireField('glitchDurationMs', rawConfig.glitchDurationMs));
  config.glitchForceHorizontal = requireBoolean('glitchForceHorizontal', requireField('glitchForceHorizontal', rawConfig.glitchForceHorizontal));
  config.glitchForceVertical = requireBoolean('glitchForceVertical', requireField('glitchForceVertical', rawConfig.glitchForceVertical));
  config.glitchRandomEmotion = requireBoolean('glitchRandomEmotion', requireField('glitchRandomEmotion', rawConfig.glitchRandomEmotion));
  config.glitchDiff = requireNumberRange('glitchDiff', requireField('glitchDiff', rawConfig.glitchDiff));
  config.driftEnabled = requireBoolean('driftEnabled', requireField('driftEnabled', rawConfig.driftEnabled));
  config.driftIntervalMs = requireNumberRange('driftIntervalMs', requireField('driftIntervalMs', rawConfig.driftIntervalMs));
  config.driftPixels = requireNumberRange('driftPixels', requireField('driftPixels', rawConfig.driftPixels));
  config.driftDurationMs = requireNumberRange('driftDurationMs', requireField('driftDurationMs', rawConfig.driftDurationMs));
  config.driftTimingFunction = String(requireField('driftTimingFunction', rawConfig.driftTimingFunction));
  config.driftHoldMs = requireNumberRange('driftHoldMs', requireField('driftHoldMs', rawConfig.driftHoldMs));
  config.driftReturnMs = requireNumberRange('driftReturnMs', requireField('driftReturnMs', rawConfig.driftReturnMs));
  config.driftReturnTimingFunction = String(requireField('driftReturnTimingFunction', rawConfig.driftReturnTimingFunction));
  config.horizontalDriftEnabled = requireBoolean('horizontalDriftEnabled', requireField('horizontalDriftEnabled', rawConfig.horizontalDriftEnabled));
  config.horizontalDriftIntervalMs = requireNumberRange('horizontalDriftIntervalMs', requireField('horizontalDriftIntervalMs', rawConfig.horizontalDriftIntervalMs));
  config.horizontalDriftPixels = requireNumberRange('horizontalDriftPixels', requireField('horizontalDriftPixels', rawConfig.horizontalDriftPixels));
  config.horizontalDriftDurationMs = requireNumberRange('horizontalDriftDurationMs', requireField('horizontalDriftDurationMs', rawConfig.horizontalDriftDurationMs));
  config.horizontalDriftTimingFunction = String(requireField('horizontalDriftTimingFunction', rawConfig.horizontalDriftTimingFunction));
  config.textPollIntervalMs = requireNumber('textPollIntervalMs', requireField('textPollIntervalMs', rawConfig.textPollIntervalMs));
  config.activityBridgeEnabled = requireBoolean('activityBridgeEnabled', requireField('activityBridgeEnabled', rawConfig.activityBridgeEnabled));
  config.claraActivityUrl = String(requireField('claraActivityUrl', rawConfig.claraActivityUrl));
  config.avatarStatusBridgeEnabled = requireBoolean('avatarStatusBridgeEnabled', requireField('avatarStatusBridgeEnabled', rawConfig.avatarStatusBridgeEnabled));
  config.claraAvatarStatusUrl = String(requireField('claraAvatarStatusUrl', rawConfig.claraAvatarStatusUrl));
  config.maxBodyBytes = requireNumber('maxBodyBytes', requireField('maxBodyBytes', rawConfig.maxBodyBytes));
  config.controlToken = requireField('controlToken', rawConfig.controlToken);
  if (typeof config.controlToken !== 'string') failConfig('controlToken must be a string');
  config.epaper = requireEpaperConfig(requireField('epaper', rawConfig.epaper));

  return config;
}

function requireEpaperConfig(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    failConfig('epaper must be an object');
  }
  const epaper = {};
  epaper.captureIntervalMs = requireNumber('epaper.captureIntervalMs', requireField('epaper.captureIntervalMs', value.captureIntervalMs));
  epaper.captureTimeoutMs = value.captureTimeoutMs === undefined
    ? undefined
    : requireNumber('epaper.captureTimeoutMs', value.captureTimeoutMs);
  epaper.displayUpdateTimeoutMs = value.displayUpdateTimeoutMs === undefined
    ? undefined
    : requireNumber('epaper.displayUpdateTimeoutMs', value.displayUpdateTimeoutMs);
  epaper.establishPanelOnStart = value.establishPanelOnStart === undefined
    ? undefined
    : requireBoolean('epaper.establishPanelOnStart', value.establishPanelOnStart);
  epaper.displayMode = String(requireField('epaper.displayMode', value.displayMode));
  if (epaper.displayMode !== 'hardware' && epaper.displayMode !== 'log') {
    failConfig('epaper.displayMode must be hardware or log');
  }
  epaper.browserPath = String(requireField('epaper.browserPath', value.browserPath));
  epaper.pythonPath = requireString('epaper.pythonPath', requireField('epaper.pythonPath', value.pythonPath));
  return epaper;
}

// Load config with graceful error handling.
let bootConfig;
try {
  bootConfig = validateConfig(JSON.parse(await readFile(CONFIG_PATH, 'utf8')));
} catch (err) {
  console.error('Failed to load config.json:', err.message);
  process.exit(1);
}

const PORT = bootConfig.port;
const HOST = bootConfig.host;
const THEME = bootConfig.theme;
const AUTH_TOKEN = bootConfig.controlToken;
const EXPRESSIONS_DIR = join(DIR, 'images', 'expressions', THEME);

async function loadExpressionDescriptions(expressionNames) {
  const descriptions = {};
  for (const name of expressionNames) {
    try {
      descriptions[name] = (await readFile(join(EXPRESSIONS_DIR, `${name}.txt`), 'utf8')).trim();
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      descriptions[name] = '';
    }
  }
  return descriptions;
}

// Cache valid expression names (strip .png) and descriptions from the directory.
let validExpressions;
let expressionDescriptions;
try {
  const expressionNames = (await readdir(EXPRESSIONS_DIR))
    .filter(f => /\.png$/i.test(f))
    .map(f => f.replace(/\.png$/i, ''))
    .sort();
  validExpressions = new Set(expressionNames);
  expressionDescriptions = await loadExpressionDescriptions(expressionNames);
} catch (err) {
  if (err.code === 'ENOENT') {
    console.error(`Expressions directory not found: ${EXPRESSIONS_DIR}`);
  } else {
    console.error('Failed to read expressions directory:', err.message);
  }
  process.exit(1);
}

// Inject config once at boot.
const injectedConfig = {
  maskColor: bootConfig.maskColor,
  expressionsUrl: `/images/expressions/${THEME}/`,
  switchMs: bootConfig.switchMs,
  switchTimingFunction: bootConfig.switchTimingFunction,
  switchSplicePixels: bootConfig.switchSplicePixels,
  snapScrollMs: bootConfig.snapScrollMs,
  snapTimingFunction: bootConfig.snapTimingFunction,
  snapHoldMs: bootConfig.snapHoldMs,
  pollIntervalMs: bootConfig.pollIntervalMs,
  glitchEnabled: bootConfig.glitchEnabled,
  glitchIntervalMs: bootConfig.glitchIntervalMs,
  glitchDurationMs: bootConfig.glitchDurationMs,
  glitchForceHorizontal: bootConfig.glitchForceHorizontal,
  glitchForceVertical: bootConfig.glitchForceVertical,
  glitchDiff: bootConfig.glitchDiff,
  glitchRandomEmotion: bootConfig.glitchRandomEmotion,
  driftEnabled: bootConfig.driftEnabled,
  driftIntervalMs: bootConfig.driftIntervalMs,
  driftPixels: bootConfig.driftPixels,
  driftDurationMs: bootConfig.driftDurationMs,
  driftTimingFunction: bootConfig.driftTimingFunction,
  driftHoldMs: bootConfig.driftHoldMs,
  driftReturnMs: bootConfig.driftReturnMs,
  driftReturnTimingFunction: bootConfig.driftReturnTimingFunction,
  horizontalDriftEnabled: bootConfig.horizontalDriftEnabled,
  horizontalDriftIntervalMs: bootConfig.horizontalDriftIntervalMs,
  horizontalDriftPixels: bootConfig.horizontalDriftPixels,
  horizontalDriftDurationMs: bootConfig.horizontalDriftDurationMs,
  horizontalDriftTimingFunction: bootConfig.horizontalDriftTimingFunction,
  textPollIntervalMs: bootConfig.textPollIntervalMs,
};
const configScript = `<script>window.__CONFIG__=${JSON.stringify(injectedConfig)}</script>`;

// Current expression state — initialized to idle.
let currentRevision = 0;
let currentState = { expression: 'idle', value: 0, revision: currentRevision };
let lastAvatarStatusErrorMessage = '';
let textRevision = 0;
const textClients = new Set();
const TEXT_STATE_MAX_CHARS = 12000;
const currentTextState = {
  title: '',
  text: '',
  segments: [],
  revision: textRevision,
  updatedAt: new Date().toISOString(),
};

// Dashboard status state — status bar + token grid above avatar.
const GRID_TTL_MS = 2000;
const STATUS_SUCCESS_MS = 1500;
const STATUS_ERROR_MS = 2000;
let dashboardRevision = 0;
let dashboardGridCellId = 0;
const dashboardState = {
  status: 'idle',
  tool: '',
  taskName: '',
  stepLabel: '',
  grid: [],
  lastHeartbeatAt: 0,
  revision: dashboardRevision,
};

function touchDashboard() {
  dashboardRevision += 1;
  dashboardState.revision = dashboardRevision;
}

function cleanupGrid(now) {
  dashboardState.grid = dashboardState.grid.filter(cell => cell.expiresAt > now);
}

function allocateGridCell(char) {
  const now = Date.now();
  cleanupGrid(now);
  dashboardGridCellId += 1;
  dashboardState.grid.push({ id: dashboardGridCellId, char, expiresAt: now + GRID_TTL_MS });
  touchDashboard();
}

function publishDashboard() {
  for (const res of dashboardClients) {
    try {
      res.write(`event: dashboard\ndata: ${JSON.stringify(dashboardState)}\n\n`);
    } catch {
      dashboardClients.delete(res);
    }
  }
}

const dashboardClients = new Set();
let epaperCapture = null;

function setStatus(status, duration) {
  dashboardState.status = status;
  touchDashboard();
  if (duration > 0) {
    setTimeout(() => {
      if (dashboardState.status === status) {
        dashboardState.status = 'idle';
        touchDashboard();
        publishDashboard();
      }
    }, duration);
  }
}

function clearTaskInfo() {
  dashboardState.taskName = '';
  dashboardState.stepLabel = '';
  touchDashboard();
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.png': 'image/png',
};

// Cache-Control per extension: HTML/JS no-store, PNGs long-lived.
const CACHE = {
  '.html': 'no-store, no-cache, must-revalidate',
  '.json': 'no-store, no-cache, must-revalidate',
  '.js': 'no-store, no-cache, must-revalidate',
  '.png': 'public, max-age=31536000, immutable',
};

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': CACHE['.json'] });
  res.end(JSON.stringify(payload));
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': CACHE['.html'] });
  res.end(text);
}

function isAuthorized(req) {
  if (!AUTH_TOKEN) return true;
  return (
    req.headers.authorization === `Bearer ${AUTH_TOKEN}` ||
    req.headers['x-clara-avatar-token'] === AUTH_TOKEN
  );
}

function normalizeSegmentKind(kind) {
  return ['chat', 'user', 'reasoning', 'task', 'tool', 'status'].includes(kind) ? kind : 'chat';
}

function touchTextState() {
  textRevision += 1;
  currentTextState.revision = textRevision;
  currentTextState.updatedAt = new Date().toISOString();
}

function rebuildTextStateText() {
  let remaining = TEXT_STATE_MAX_CHARS;
  const kept = [];
  for (let i = currentTextState.segments.length - 1; i >= 0; i--) {
    const segment = currentTextState.segments[i];
    if (!segment?.text) continue;
    if (segment.text.length <= remaining) {
      kept.unshift(segment);
      remaining -= segment.text.length;
    } else {
      kept.unshift({ ...segment, text: segment.text.slice(-remaining) });
      remaining = 0;
    }
    if (remaining <= 0) break;
  }
  currentTextState.segments = kept;
  currentTextState.text = currentTextState.segments.map(segment => segment.text).join('');
}

function appendTextSegment(kind, text) {
  if (!text) return;
  const normalizedKind = normalizeSegmentKind(kind);
  const previous = currentTextState.segments[currentTextState.segments.length - 1];
  if (previous?.kind === normalizedKind) {
    previous.text += text;
  } else {
    currentTextState.segments.push({ kind: normalizedKind, text });
  }
  rebuildTextStateText();
}

function normalizeTextSegments(segments) {
  const normalized = [];
  for (const segment of segments.slice(-120)) {
    if (!segment || typeof segment !== 'object') continue;
    const text = typeof segment.text === 'string' ? segment.text : '';
    if (!text) continue;
    normalized.push({ kind: normalizeSegmentKind(segment.kind), text });
  }
  return normalized;
}

function patchText(body = {}) {
  const mode = typeof body.mode === 'string' ? body.mode : body.append ? 'append' : 'replace';
  const text = typeof body.text === 'string' ? body.text : '';
  const kind = normalizeSegmentKind(body.kind);

  if (typeof body.title === 'string') currentTextState.title = body.title.slice(0, 160);

  if (mode === 'clear') {
    currentTextState.text = '';
    currentTextState.segments = [];
    if (body.title === undefined) currentTextState.title = '';
  } else if (mode === 'append') {
    appendTextSegment(kind, text);
  } else if (Array.isArray(body.segments)) {
    currentTextState.segments = normalizeTextSegments(body.segments);
    rebuildTextStateText();
  } else {
    currentTextState.text = text.slice(-TEXT_STATE_MAX_CHARS);
    currentTextState.segments = currentTextState.text ? [{ kind, text: currentTextState.text }] : [];
  }

  touchTextState();
}

function writeTextEvent(res, payload = {}) {
  res.write(`event: text\ndata: ${JSON.stringify({ type: 'text', payload, text: currentTextState })}\n\n`);
}

function publishText(payload = {}) {
  for (const res of textClients) {
    try {
      writeTextEvent(res, payload);
    } catch {
      textClients.delete(res);
    }
  }
}

async function readRequestBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > bootConfig.maxBodyBytes) {
      const err = new Error('Request body too large');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function normalizeExpressionValue(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1) {
    return value;
  }

  if (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'number' &&
    typeof value[1] === 'number' &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1]) &&
    value[0] >= 0 &&
    value[0] <= 1 &&
    value[1] >= 0 &&
    value[1] <= 1
  ) {
    return value[0] <= value[1] ? value : [value[1], value[0]];
  }

  return null;
}

function recordFrom(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function sameAvatarValue(left, right) {
  if (typeof left === 'number' && typeof right === 'number') return left === right;
  return Array.isArray(left)
    && Array.isArray(right)
    && left.length === right.length
    && left.every((value, index) => value === right[index]);
}

function applyRemoteAvatarStatus(value, source) {
  const payload = recordFrom(value);
  if (!payload) return false;
  const status = recordFrom(payload.status) ?? payload;
  const expression = typeof status.expression === 'string' ? status.expression : '';
  const normalizedValue = normalizeExpressionValue(status.value);
  if (!expression || normalizedValue === null || !validExpressions.has(expression)) return false;
  if (currentState.expression === expression && sameAvatarValue(currentState.value, normalizedValue)) return false;

  currentRevision += 1;
  currentState = { expression, value: normalizedValue, revision: currentRevision };
  console.log(`Avatar status bridge applied ${expression} from ${source}`);
  return true;
}

function getStaticFilePath(pathname) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    return { status: 400, message: 'Bad request' };
  }

  if (decodedPath === '/') decodedPath = '/index.html';

  if (decodedPath === '/index.html') return { filePath: join(DIR, 'index.html'), servePath: decodedPath };
  if (decodedPath === '/renderer.js') return { filePath: join(DIR, 'renderer.js'), servePath: decodedPath };
  if (decodedPath === '/vendor/marked/marked.umd.js') {
    return { filePath: join(DIR, 'vendor', 'marked', 'marked.umd.js'), servePath: decodedPath };
  }
  if (decodedPath === '/vendor/dompurify/purify.min.js') {
    return { filePath: join(DIR, 'vendor', 'dompurify', 'purify.min.js'), servePath: decodedPath };
  }

  const imagePrefix = `/images/expressions/${THEME}/`;
  if (decodedPath.startsWith(imagePrefix)) {
    const imageName = decodedPath.slice(imagePrefix.length);
    if (!/^[a-zA-Z0-9_.-]+\.png$/.test(imageName)) return { status: 404, message: 'Not found' };

    const filePath = resolve(EXPRESSIONS_DIR, imageName);
    const dirPrefix = resolve(EXPRESSIONS_DIR) + '/';
    if (!filePath.startsWith(dirPrefix)) return { status: 403, message: 'Forbidden' };
    return { filePath, servePath: decodedPath };
  }

  return { status: 404, message: 'Not found' };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = url.pathname;

  try {
    // POST /expression — validate against cached expression names
    if (req.method === 'POST' && pathname === '/expression') {
      if (!isAuthorized(req)) {
        return sendJson(res, 401, { error: 'Unauthorized' });
      }

      let parsed;
      try {
        parsed = JSON.parse(await readRequestBody(req));
      } catch (err) {
        if (err.status === 413) return sendJson(res, 413, { error: 'Request body too large' });
        return sendJson(res, 400, { error: 'Invalid JSON' });
      }

      if (typeof parsed !== 'object' || parsed === null) {
        return sendJson(res, 400, { error: 'Request body must be a JSON object' });
      }

      const { expression, value } = parsed;
      if (typeof expression !== 'string' || !expression) {
        return sendJson(res, 400, { error: 'Missing or invalid "expression" field (string required)' });
      }
      const normalizedValue = normalizeExpressionValue(value);
      if (normalizedValue === null) {
        return sendJson(res, 400, { error: '"value" must be a number from 0 to 1 or a two-number range [min,max] from 0 to 1' });
      }
      if (!validExpressions.has(expression)) {
        return sendJson(res, 400, { error: `Unknown expression: "${expression}"` });
      }

      currentRevision += 1;
      currentState = { expression, value: normalizedValue, revision: currentRevision };
      return sendJson(res, 200, { ok: true, expression, value: normalizedValue, revision: currentRevision });
    }

    // GET /status — return current expression state
    if (req.method === 'GET' && pathname === '/status') {
      return sendJson(res, 200, currentState);
    }

    // GET /health — return service liveness and loaded asset summary
    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, {
        ok: epaperCapture?.status?.ok !== false,
        service: 'clara-avatar-epaper',
        theme: THEME,
        expressions: validExpressions.size,
        revision: currentRevision,
        textRevision,
        epaper: epaperCapture?.status ?? null,
      });
    }

    // GET /expressions — return available expression names and usage notes
    if (req.method === 'GET' && pathname === '/expressions') {
      return sendJson(res, 200, expressionDescriptions);
    }

    // GET /text — return current token stream state
    if (req.method === 'GET' && pathname === '/text') {
      return sendJson(res, 200, currentTextState);
    }

    // GET /text/events — push token stream state updates to the browser
    if (req.method === 'GET' && pathname === '/text/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      writeTextEvent(res, { source: 'initial' });
      textClients.add(res);
      req.on('close', () => textClients.delete(res));
      return;
    }

    // GET /dashboard — return current status area state
    if (req.method === 'GET' && pathname === '/dashboard') {
      return sendJson(res, 200, dashboardState);
    }

    // GET /dashboard/events — push status area state updates to the browser
    if (req.method === 'GET' && pathname === '/dashboard/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      res.write(`event: dashboard\ndata: ${JSON.stringify(dashboardState)}\n\n`);
      dashboardClients.add(res);
      req.on('close', () => dashboardClients.delete(res));
      return;
    }

    // POST /text — replace or append token stream text
    if (req.method === 'POST' && pathname === '/text') {
      if (!isAuthorized(req)) {
        return sendJson(res, 401, { error: 'Unauthorized' });
      }

      let parsed;
      try {
        parsed = JSON.parse(await readRequestBody(req));
      } catch (err) {
        if (err.status === 413) return sendJson(res, 413, { error: 'Request body too large' });
        return sendJson(res, 400, { error: 'Invalid JSON' });
      }

      if (typeof parsed !== 'object' || parsed === null) {
        return sendJson(res, 400, { error: 'Request body must be a JSON object' });
      }

      patchText(parsed);
      publishText({ source: 'api' });
      return sendJson(res, 200, currentTextState);
    }

    // POST /text/clear — clear token stream text
    if (req.method === 'POST' && pathname === '/text/clear') {
      if (!isAuthorized(req)) {
        return sendJson(res, 401, { error: 'Unauthorized' });
      }
      patchText({ mode: 'clear' });
      publishText({ source: 'api' });
      return sendJson(res, 200, currentTextState);
    }

    // Static files
    if (req.method === 'GET') {
      const staticTarget = getStaticFilePath(pathname);
      if (!staticTarget.filePath) return sendText(res, staticTarget.status, staticTarget.message);
      const { filePath, servePath } = staticTarget;

      let data;
      try { data = await readFile(filePath); }
      catch (err) {
        if (err.code === 'ENOENT' || err.code === 'EISDIR') return sendText(res, 404, 'Not found');
        throw err;
      }

      const ext = extname(filePath).toLowerCase();
      const contentType = MIME[ext] || 'application/octet-stream';
      const cacheControl = CACHE[ext] || CACHE['.html'];

      let body = data;
      if (servePath === '/index.html') {
        // Case-insensitive replace for </head>
        body = data.toString('utf8').replace(/<\/head\s*>/i, configScript + '\n</head>');
      }

      res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': cacheControl });
      return res.end(body);
    }

    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': CACHE['.html'] });
    res.end('Method not allowed');
  } catch (err) {
    console.error('Request error:', err);
    if (!res.headersSent) sendText(res, 500, 'Internal server error');
  }
});

function textPatchFromActivity(envelope) {
  if (!envelope || typeof envelope !== 'object') return null;
  const event = envelope.event && typeof envelope.event === 'object' ? envelope.event : {};
  const userText = userTextFromActivity(envelope, event);
  if (userText) return { kind: 'user', text: `\n${userText}\n` };
  if (envelope.type === 'llm.token' && typeof event.text === 'string') {
    return { kind: event.channel === 'reasoning' ? 'reasoning' : 'chat', text: event.text };
  }
  if (envelope.type === 'task.step.token' && typeof event.text === 'string') {
    return { kind: 'task', text: event.text };
  }
  if (envelope.type === 'tool.call.started') {
    const name = typeof event.name === 'string' ? event.name : 'tool';
    const args = Object.prototype.hasOwnProperty.call(event, 'arguments') ? event.arguments : {};
    const payload = event.error
      ? { arguments: args, rawArguments: event.rawArguments, error: event.error }
      : args;
    return { kind: 'tool', text: formatToolTrace('call', name, 'json', stringifyForTrace(payload)) };
  }
  if (envelope.type === 'tool.call.finished') {
    const name = typeof event.name === 'string' ? event.name : 'tool';
    const result = textFromActivityValue(event.result) || (typeof event.error === 'string' ? `Error: ${event.error}` : '');
    return { kind: 'tool', text: formatToolTrace('result', name, 'text', result) };
  }
  if (envelope.type === 'task.step.started') {
    const label = typeof event.label === 'string' ? event.label : typeof event.stepId === 'string' ? event.stepId : 'task step';
    return { kind: 'status', text: `\n[task] ${label}\n` };
  }
  if (envelope.type === 'chat.started') return { kind: 'status', text: '\n[chat started]\n' };
  if (envelope.type === 'chat.finished') return { kind: 'status', text: '\n[chat finished]\n' };
  if (envelope.type === 'chat.failed') return { kind: 'status', text: '\n[chat failed]\n' };
  if (envelope.type === 'task.started') return { kind: 'status', text: '\n[task started]\n' };
  if (envelope.type === 'task.finished') return { kind: 'status', text: '\n[task finished]\n' };
  if (envelope.type === 'task.error') return { kind: 'status', text: '\n[task error]\n' };
  return null;
}

function formatToolTrace(kind, name, language, content) {
  return `\n<!-- clara-tool-trace:start -->\nTool ${kind}: \`${name}\`\n\n${markdownFence(language, content)}\n<!-- clara-tool-trace:end -->\n`;
}

function stringifyForTrace(value) {
  try {
    const json = JSON.stringify(value, null, 2);
    return json === undefined ? 'undefined' : json;
  } catch {
    return String(value);
  }
}

function markdownFence(language, content) {
  const text = String(content);
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(text) + 1));
  const separator = text.endsWith('\n') ? '' : '\n';
  return `${fence}${language}\n${text}${separator}${fence}`;
}

function longestBacktickRun(content) {
  let longest = 0;
  let current = 0;
  for (const char of content) {
    if (char === '`') {
      current += 1;
      longest = Math.max(longest, current);
    } else {
      current = 0;
    }
  }
  return longest;
}

function userTextFromActivity(envelope, event) {
  if (['chat.user.message', 'user.message', 'chat.message.user', 'message.user'].includes(envelope.type)) {
    return textFromActivityValue(event.text ?? event.content ?? event.message).trim();
  }

  const message = event.message && typeof event.message === 'object' ? event.message : null;
  if (event.role === 'user') {
    return textFromActivityValue(event.text ?? event.content ?? message).trim();
  }
  if (message?.role === 'user') {
    return textFromActivityValue(message.text ?? message.content ?? message).trim();
  }
  return '';
}

function textFromActivityValue(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(textFromActivityValue).filter(Boolean).join('\n');
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if (Array.isArray(value.content)) return textFromActivityValue(value.content);
    if (Array.isArray(value.parts)) return textFromActivityValue(value.parts);
    if (typeof value.name === 'string') return value.name;
  }
  return '';
}

function handleActivityEnvelope(envelope) {
  if (envelope?.type === 'avatar.expression.changed') {
    applyRemoteAvatarStatus(envelope.event, 'clara-activity');
  }

  const patch = textPatchFromActivity(envelope);
  if (patch?.text) {
    patchText({ mode: 'append', ...patch });
    publishText({ source: 'clara-activity', activitySeq: envelope.seq });
  }
  handleDashboardActivity(envelope);
}

function handleDashboardActivity(envelope) {
  const event = envelope.event && typeof envelope.event === 'object' ? envelope.event : {};
  const type = envelope.type;
  let changed = false;

  if (type === 'system.heartbeat') {
    dashboardState.lastHeartbeatAt = Date.now();
    touchDashboard();
    changed = true;
  } else if (type === 'chat.started' || type === 'llm.request.started') {
    setStatus('thinking');
    allocateGridCell('\u2591');
    changed = true;
  } else if (type === 'llm.first_token') {
    setStatus('idle');
    changed = true;
  } else if (type === 'tool.call.started') {
    dashboardState.tool = typeof event.name === 'string' ? event.name : 'tool';
    setStatus('tool');
    changed = true;
  } else if (type === 'task.finished') {
    setStatus('success', STATUS_SUCCESS_MS);
    clearTaskInfo();
    changed = true;
  } else if (type === 'chat.finished') {
    setStatus('success', STATUS_SUCCESS_MS);
    changed = true;
  } else if (type === 'task.failed' || type === 'task.error') {
    setStatus('error', STATUS_ERROR_MS);
    clearTaskInfo();
    changed = true;
  } else if (type === 'chat.failed') {
    setStatus('error', STATUS_ERROR_MS);
    changed = true;
  } else if (type === 'task.started') {
    clearTaskInfo();
    dashboardState.taskName = typeof event.taskName === 'string' ? event.taskName : '';
    setStatus('task');
    changed = true;
  } else if (type === 'task.step.started') {
    dashboardState.stepLabel = typeof event.label === 'string' ? event.label : '';
    touchDashboard();
    changed = true;
  } else if (type === 'task.cancelled') {
    clearTaskInfo();
    dashboardState.tool = '';
    setStatus('idle');
    changed = true;
  } else if (type === 'chat.cancelled') {
    dashboardState.tool = '';
    clearTaskInfo();
    setStatus('idle');
    changed = true;
  } else if (type === 'llm.token') {
    const channel = event.channel === 'reasoning' ? 'reasoning' : 'content';
    if (channel === 'content') {
      allocateGridCell('\u2588');
    } else {
      allocateGridCell('\u2593');
    }
    changed = true;
  } else if (type === 'task.step.token') {
    allocateGridCell('\u2592');
    changed = true;
  }

  if (changed) publishDashboard();
}

async function refreshAvatarStatusBridge() {
  if (!bootConfig.avatarStatusBridgeEnabled) return;
  try {
    const response = await fetch(bootConfig.claraAvatarStatusUrl);
    if (!response.ok) throw new Error(`avatar status returned ${response.status}`);
    applyRemoteAvatarStatus(await response.json(), 'clara-status');
    if (lastAvatarStatusErrorMessage) {
      console.log('Avatar status bridge connected');
      lastAvatarStatusErrorMessage = '';
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message !== lastAvatarStatusErrorMessage) {
      console.warn(`Avatar status bridge disconnected: ${message}`);
      lastAvatarStatusErrorMessage = message;
    }
  }
}

function parseSseEvents(buffer, onEnvelope) {
  let rest = buffer;
  let boundary = rest.indexOf('\n\n');
  while (boundary !== -1) {
    const frame = rest.slice(0, boundary);
    rest = rest.slice(boundary + 2);
    const data = frame
      .split('\n')
      .filter(line => line.startsWith('data: '))
      .map(line => line.slice(6))
      .join('\n');
    if (data) {
      try {
        onEnvelope(JSON.parse(data));
      } catch (error) {
        console.warn('Ignoring malformed Clara activity event:', error);
      }
    }
    boundary = rest.indexOf('\n\n');
  }
  return rest;
}

async function runAssistantActivityBridge() {
  let lastSeq = Number.MAX_SAFE_INTEGER;
  let lastErrorMessage = '';
  for (;;) {
    try {
      await refreshAvatarStatusBridge();
      const response = await fetch(`${bootConfig.claraActivityUrl}?since=${lastSeq}`);
      if (!response.ok || !response.body) {
        throw new Error(`Clara activity stream returned ${response.status}`);
      }
      if (lastErrorMessage) {
        console.log('Clara activity bridge connected');
        lastErrorMessage = '';
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        buffer = parseSseEvents(buffer, envelope => {
          if (typeof envelope?.seq === 'number') lastSeq = envelope.seq;
          handleActivityEnvelope(envelope);
        });
      }
      buffer += decoder.decode();
      parseSseEvents(buffer, envelope => {
        if (typeof envelope?.seq === 'number') lastSeq = envelope.seq;
        handleActivityEnvelope(envelope);
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== lastErrorMessage) {
        console.warn(`Clara activity bridge disconnected: ${message}`);
        lastErrorMessage = message;
      }
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
  }
}

if (bootConfig.activityBridgeEnabled) {
  runAssistantActivityBridge();
} else if (bootConfig.avatarStatusBridgeEnabled) {
  void refreshAvatarStatusBridge();
}

server.listen(PORT, HOST, () => {
  const localUrl = `http://127.0.0.1:${PORT}/`;
  epaperCapture = createEpaperCaptureLoop(bootConfig.epaper, { appUrl: localUrl });
  void epaperCapture.start().catch((error) => {
    console.error('Clara avatar e-paper capture failed:', error);
  });
  console.log(`Clara Avatar e-paper → http://${HOST}:${PORT}`);
  console.log(`Clara Avatar e-paper capture → ${localUrl}`);
  if (bootConfig.activityBridgeEnabled) console.log(`Clara activity bridge → ${bootConfig.claraActivityUrl}`);
  if (bootConfig.avatarStatusBridgeEnabled) console.log(`Avatar status bridge → ${bootConfig.claraAvatarStatusUrl}`);
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  const forceExit = setTimeout(() => process.exit(0), 2500);
  forceExit.unref();

  try {
    await epaperCapture?.stop();
  } catch (error) {
    console.error(`Failed to stop e-paper capture after ${signal}:`, error);
  }

  server.close(() => process.exit(0));
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
