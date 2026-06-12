/**
 * Clara Avatar Kiosk — Server
 *
 * Run with: node server.mjs
 *
 * Reads config and the expressions directory on boot.
 * Nothing is cached between requests beyond the initial directory listing.
 */
import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const DIR = fileURLToPath(new URL('.', import.meta.url));
const CONFIG_PATH = join(DIR, 'config.json');
const SERVICE_TOKEN_HEADER = 'x-clara-service-token';
const SERVICE_AUTH_PATH = join(homedir(), '.clara', 'shared', 'service-auth.json');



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
  config.switchSplicePercent = requireNumberRange('switchSplicePercent', requireField('switchSplicePercent', rawConfig.switchSplicePercent));
  config.snapScrollMs = requireNumber('snapScrollMs', requireField('snapScrollMs', rawConfig.snapScrollMs));
  config.snapTimingFunction = String(requireField('snapTimingFunction', rawConfig.snapTimingFunction));
  config.snapHoldMs = requireNumber('snapHoldMs', requireField('snapHoldMs', rawConfig.snapHoldMs));
  config.pollIntervalMs = requireNumber('pollIntervalMs', requireField('pollIntervalMs', rawConfig.pollIntervalMs));
  config.glitchIntervalMs = requireNumberRange('glitchIntervalMs', requireField('glitchIntervalMs', rawConfig.glitchIntervalMs));
  config.glitchDurationMs = requireNumberRange('glitchDurationMs', requireField('glitchDurationMs', rawConfig.glitchDurationMs));
  config.glitchForceHorizontal = requireBoolean('glitchForceHorizontal', requireField('glitchForceHorizontal', rawConfig.glitchForceHorizontal));
  config.glitchForceVertical = requireBoolean('glitchForceVertical', requireField('glitchForceVertical', rawConfig.glitchForceVertical));
  config.glitchRandomEmotion = requireBoolean('glitchRandomEmotion', requireField('glitchRandomEmotion', rawConfig.glitchRandomEmotion));
  config.glitchDiffPercent = requireNumberRange('glitchDiffPercent', requireField('glitchDiffPercent', rawConfig.glitchDiffPercent));
  config.driftEnabled = requireBoolean('driftEnabled', requireField('driftEnabled', rawConfig.driftEnabled));
  config.driftIntervalMs = requireNumberRange('driftIntervalMs', requireField('driftIntervalMs', rawConfig.driftIntervalMs));
  config.driftPercent = requireNumberRange('driftPercent', requireField('driftPercent', rawConfig.driftPercent));
  config.driftDurationMs = requireNumberRange('driftDurationMs', requireField('driftDurationMs', rawConfig.driftDurationMs));
  config.driftTimingFunction = String(requireField('driftTimingFunction', rawConfig.driftTimingFunction));
  config.driftHoldMs = requireNumberRange('driftHoldMs', requireField('driftHoldMs', rawConfig.driftHoldMs));
  config.driftReturnMs = requireNumberRange('driftReturnMs', requireField('driftReturnMs', rawConfig.driftReturnMs));
  config.driftReturnTimingFunction = String(requireField('driftReturnTimingFunction', rawConfig.driftReturnTimingFunction));
  config.horizontalDriftEnabled = requireBoolean('horizontalDriftEnabled', requireField('horizontalDriftEnabled', rawConfig.horizontalDriftEnabled));
  config.horizontalDriftIntervalMs = requireNumberRange('horizontalDriftIntervalMs', requireField('horizontalDriftIntervalMs', rawConfig.horizontalDriftIntervalMs));
  config.horizontalDriftPercent = requireNumberRange('horizontalDriftPercent', requireField('horizontalDriftPercent', rawConfig.horizontalDriftPercent));
  config.horizontalDriftDurationMs = requireNumberRange('horizontalDriftDurationMs', requireField('horizontalDriftDurationMs', rawConfig.horizontalDriftDurationMs));
  config.horizontalDriftTimingFunction = String(requireField('horizontalDriftTimingFunction', rawConfig.horizontalDriftTimingFunction));
  config.textPollIntervalMs = requireNumber('textPollIntervalMs', requireField('textPollIntervalMs', rawConfig.textPollIntervalMs));
  config.activityBridgeEnabled = requireBoolean('activityBridgeEnabled', requireField('activityBridgeEnabled', rawConfig.activityBridgeEnabled));
  config.claraActivityUrl = String(requireField('claraActivityUrl', rawConfig.claraActivityUrl));
  config.maxBodyBytes = requireNumber('maxBodyBytes', requireField('maxBodyBytes', rawConfig.maxBodyBytes));
  config.controlToken = requireField('controlToken', rawConfig.controlToken);
  if (typeof config.controlToken !== 'string') failConfig('controlToken must be a string');
  config.vitalsPollMs = requireNumber('vitalsPollMs', requireField('vitalsPollMs', rawConfig.vitalsPollMs));
  config.vitalsTargets = requireVitalsTargets('vitalsTargets', requireField('vitalsTargets', rawConfig.vitalsTargets));
  // Optional, editable. "City, Country" (e.g. "Corinth, Greece") — empty disables weather.
  config.weatherLocation = typeof rawConfig.weatherLocation === 'string' ? rawConfig.weatherLocation.trim() : '';

  return config;
}

function requireVitalsTargets(name, value) {
  if (!Array.isArray(value)) failConfig(`${name} must be an array`);
  return value.map((target, i) => {
    if (!target || typeof target !== 'object') failConfig(`${name}[${i}] must be an object`);
    return {
      name: requireString(`${name}[${i}].name`, target.name),
      url: requireString(`${name}[${i}].url`, target.url),
    };
  });
}

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

async function serviceAuthToken() {
  try {
    const parsed = JSON.parse(await readFile(SERVICE_AUTH_PATH, 'utf8'));
    const token = typeof parsed.token === 'string' ? parsed.token.trim() : '';
    if (token) return token;
  } catch {
  }
  throw new Error(`Missing service auth token at ${SERVICE_AUTH_PATH}`);
}

function activityStreamUrl(since) {
  const url = new URL(bootConfig.claraActivityUrl);
  url.searchParams.set('since', String(since));
  return url.toString();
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

if (!AUTH_TOKEN && !isLoopbackHost(HOST)) {
  failConfig('controlToken is required when host is not loopback');
}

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
  switchSplicePercent: bootConfig.switchSplicePercent,
  snapScrollMs: bootConfig.snapScrollMs,
  snapTimingFunction: bootConfig.snapTimingFunction,
  snapHoldMs: bootConfig.snapHoldMs,
  pollIntervalMs: bootConfig.pollIntervalMs,
  glitchIntervalMs: bootConfig.glitchIntervalMs,
  glitchDurationMs: bootConfig.glitchDurationMs,
  glitchForceHorizontal: bootConfig.glitchForceHorizontal,
  glitchForceVertical: bootConfig.glitchForceVertical,
  glitchDiffPercent: bootConfig.glitchDiffPercent,
  glitchRandomEmotion: bootConfig.glitchRandomEmotion,
  driftEnabled: bootConfig.driftEnabled,
  driftIntervalMs: bootConfig.driftIntervalMs,
  driftPercent: bootConfig.driftPercent,
  driftDurationMs: bootConfig.driftDurationMs,
  driftTimingFunction: bootConfig.driftTimingFunction,
  driftHoldMs: bootConfig.driftHoldMs,
  driftReturnMs: bootConfig.driftReturnMs,
  driftReturnTimingFunction: bootConfig.driftReturnTimingFunction,
  horizontalDriftEnabled: bootConfig.horizontalDriftEnabled,
  horizontalDriftIntervalMs: bootConfig.horizontalDriftIntervalMs,
  horizontalDriftPercent: bootConfig.horizontalDriftPercent,
  horizontalDriftDurationMs: bootConfig.horizontalDriftDurationMs,
  horizontalDriftTimingFunction: bootConfig.horizontalDriftTimingFunction,
  textPollIntervalMs: bootConfig.textPollIntervalMs,
};
const configScript = `<script>window.__CONFIG__=${JSON.stringify(injectedConfig)}</script>`;

// Current expression state — initialized to idle.
let currentRevision = 0;
let currentState = { expression: 'idle', value: 0, revision: currentRevision };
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

// Dashboard status state — status bar + token-activity pulse stream.
// Pulses feed the neuron panel: each entry carries the semantic kind of the
// triggering token (chat | user | reasoning | tool | task | status), so the
// renderer can colour the pulse accordingly.
const PULSE_TTL_MS = 2000;
const STATUS_SUCCESS_MS = 1500;
const STATUS_ERROR_MS = 2000;
let dashboardRevision = 0;
let dashboardPulseId = 0;
const dashboardState = {
  status: 'idle',
  tool: '',
  taskName: '',
  stepLabel: '',
  stepParams: '',
  pulses: [],
  lastHeartbeatAt: 0,
  revision: dashboardRevision,
};

function touchDashboard() {
  dashboardRevision += 1;
  dashboardState.revision = dashboardRevision;
}

function cleanupPulses(now) {
  dashboardState.pulses = dashboardState.pulses.filter(p => p.expiresAt > now);
}

function allocatePulse(kind) {
  const now = Date.now();
  cleanupPulses(now);
  dashboardPulseId += 1;
  dashboardState.pulses.push({ id: dashboardPulseId, kind, expiresAt: now + PULSE_TTL_MS });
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
  dashboardState.stepParams = '';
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
        ok: true,
        service: 'clara-avatar-kiosk',
        theme: THEME,
        expressions: validExpressions.size,
        revision: currentRevision,
        textRevision,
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

    // GET /vitals — latest cluster vitals, aggregated from device-metrics exposers
    if (req.method === 'GET' && pathname === '/vitals') {
      return sendJson(res, 200, vitalsState);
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

    // GET /agenda — right-panel dashboard snapshot (tasks, events, todos)
    if (req.method === 'GET' && pathname === '/agenda') {
      return sendJson(res, 200, composeAgenda());
    }

    // GET /agenda/events — push agenda updates to the browser
    if (req.method === 'GET' && pathname === '/agenda/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      res.write(`event: agenda\ndata: ${JSON.stringify(composeAgenda())}\n\n`);
      agendaClients.add(res);
      req.on('close', () => agendaClients.delete(res));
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
    allocatePulse('chat');
    changed = true;
  } else if (type === 'llm.first_token') {
    setStatus('idle');
    changed = true;
  } else if (type === 'tool.call.started') {
    dashboardState.tool = typeof event.name === 'string' ? event.name : 'tool';
    setStatus('tool');
    allocatePulse('tool');
    changed = true;
  } else if (type === 'task.finished') {
    setStatus('success', STATUS_SUCCESS_MS);
    clearTaskInfo();
    allocatePulse('status');
    changed = true;
  } else if (type === 'chat.finished') {
    setStatus('success', STATUS_SUCCESS_MS);
    allocatePulse('status');
    changed = true;
  } else if (type === 'task.failed' || type === 'task.error') {
    setStatus('error', STATUS_ERROR_MS);
    clearTaskInfo();
    allocatePulse('status');
    changed = true;
  } else if (type === 'chat.failed') {
    setStatus('error', STATUS_ERROR_MS);
    allocatePulse('status');
    changed = true;
  } else if (type === 'task.started') {
    clearTaskInfo();
    dashboardState.taskName = typeof event.taskName === 'string' ? event.taskName : '';
    setStatus('task');
    allocatePulse('status');
    changed = true;
  } else if (type === 'task.step.started') {
    dashboardState.stepLabel = typeof event.label === 'string' ? event.label : '';
    dashboardState.stepParams = typeof event.paramsSummary === 'string' ? event.paramsSummary : '';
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
    const kind = event.channel === 'reasoning' ? 'reasoning' : 'chat';
    allocatePulse(kind);
    changed = true;
  } else if (type === 'task.step.token') {
    allocatePulse('task');
    changed = true;
  }

  if (changed) publishDashboard();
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

// Host vitals — polled from the device-metrics exposer and cached for the kiosk
// browser to read via GET /vitals. The exposer returns a structured snapshot
// {cpu, ram, gpu, vram}, each {pct, temp}; an unreachable host keeps its last
// shape but flips ok=false.
let vitalsState = { ok: false, updatedAt: 0, cpu: null, ram: null, gpu: null, vram: null };

async function pollVitals() {
  const target = bootConfig.vitalsTargets[0];
  if (!target) return;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const response = await fetch(target.url, { signal: controller.signal, cache: 'no-store' });
    clearTimeout(timer);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    vitalsState = {
      ok: true,
      updatedAt: Date.now(),
      cpu: data.cpu ?? null,
      ram: data.ram ?? null,
      gpu: data.gpu ?? null,
      vram: data.vram ?? null,
    };
  } catch {
    vitalsState = { ...vitalsState, ok: false };
  }
}

async function runVitalsPoller() {
  for (;;) {
    await pollVitals();
    await new Promise(resolve => setTimeout(resolve, bootConfig.vitalsPollMs));
  }
}

// Agenda — the right-panel dashboard: today's + tomorrow's calendar events and
// open todos, polled from the Clara server and pushed to the browser via SSE.
const CLARA_BASE = new URL(bootConfig.claraActivityUrl).origin;
const AGENDA_POLL_MS = 15000;
const AGENDA_MAX_EVENTS = 8;
const AGENDA_MAX_TODOS = 8;
let agendaRevision = 0;
const agendaState = { revision: 0, updatedAt: 0, date: agendaDate(), weather: null, events: [], todos: [] };
const agendaClients = new Set();
let weatherCoords = null; // { lat, lon, label } — geocoded once from config.weatherLocation
let weatherFetchedAt = 0;
const WEATHER_MIN_INTERVAL_MS = 10 * 60 * 1000; // Open-Meteo refreshes ~hourly; don't re-fetch faster than this

function agendaDate() {
  const now = new Date();
  const weekday = now.toLocaleDateString('en-GB', { weekday: 'long' }).toUpperCase();
  const dd = String(now.getDate()).padStart(2, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  return { weekday, label: `${dd}/${mm}/${now.getFullYear()}` };
}

async function fetchClaraJson(path) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`${CLARA_BASE}${path}`, {
      headers: { [SERVICE_TOKEN_HEADER]: await serviceAuthToken() },
      signal: controller.signal,
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Events for today and tomorrow, tagged with `day` so the panel can group them.
function agendaEvents(events) {
  const now = new Date();
  const today = { y: now.getFullYear(), m: now.getMonth() + 1, d: now.getDate() };
  const tmrw = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const tomorrow = { y: tmrw.getFullYear(), m: tmrw.getMonth() + 1, d: tmrw.getDate() };
  const dayOf = (at) => {
    if (at.year === today.y && at.month === today.m && at.day === today.d) return 'today';
    if (at.year === tomorrow.y && at.month === tomorrow.m && at.day === tomorrow.d) return 'tomorrow';
    return null;
  };

  return events
    .filter(e => e?.at && dayOf(e.at))
    .map(e => {
      const allDay = !!e.allDay;
      const hour = Number(e.at.hour) || 0;
      const minute = Number(e.at.minute) || 0;
      return {
        day: dayOf(e.at),
        title: typeof e.title === 'string' && e.title.trim() ? e.title : '(untitled)',
        allDay,
        minutes: allDay ? -1 : hour * 60 + minute,
        time: allDay ? 'all day' : `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
      };
    })
    .sort((a, b) => (a.day !== b.day ? (a.day === 'today' ? -1 : 1) : a.minutes - b.minutes))
    .slice(0, AGENDA_MAX_EVENTS);
}

function composeAgenda() {
  return {
    revision: agendaState.revision,
    updatedAt: agendaState.updatedAt,
    date: agendaState.date,
    weather: agendaState.weather,
    events: agendaState.events,
    todos: agendaState.todos,
  };
}

// ── Weather (Open-Meteo, no API key) ─────────────────────────────────────────
// WMO weather codes → short condition + glyph.
const WEATHER_CODES = {
  0: ['Clear', '☀'], 1: ['Mainly clear', '🌤'], 2: ['Partly cloudy', '⛅'], 3: ['Overcast', '☁'],
  45: ['Fog', '🌫'], 48: ['Rime fog', '🌫'],
  51: ['Light drizzle', '🌦'], 53: ['Drizzle', '🌦'], 55: ['Heavy drizzle', '🌦'],
  56: ['Freezing drizzle', '🌧'], 57: ['Freezing drizzle', '🌧'],
  61: ['Light rain', '🌧'], 63: ['Rain', '🌧'], 65: ['Heavy rain', '🌧'],
  66: ['Freezing rain', '🌧'], 67: ['Freezing rain', '🌧'],
  71: ['Light snow', '🌨'], 73: ['Snow', '🌨'], 75: ['Heavy snow', '🌨'], 77: ['Snow grains', '🌨'],
  80: ['Rain showers', '🌦'], 81: ['Rain showers', '🌦'], 82: ['Violent showers', '⛈'],
  85: ['Snow showers', '🌨'], 86: ['Snow showers', '🌨'],
  95: ['Thunderstorm', '⛈'], 96: ['Thunderstorm', '⛈'], 99: ['Thunderstorm', '⛈'],
};

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Geocode "City, Country" → coords. The country part (name or ISO code) filters
// the matches so e.g. "Corinth, Greece" never resolves to Corinth, Mississippi.
async function geocodeLocation(location) {
  const [name, country] = location.split(',').map(s => s.trim());
  if (!name) return null;
  const data = await fetchJson(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=10&language=en&format=json`);
  let results = Array.isArray(data?.results) ? data.results : [];
  if (country) {
    const c = country.toLowerCase();
    const filtered = results.filter(r => (r.country || '').toLowerCase() === c || (r.country_code || '').toLowerCase() === c);
    if (filtered.length) results = filtered;
  }
  const best = results.sort((a, b) => (b.population || 0) - (a.population || 0))[0];
  return best ? { lat: best.latitude, lon: best.longitude, label: best.name } : null;
}

async function refreshWeather() {
  if (!bootConfig.weatherLocation) return;
  // Throttle: the agenda loop runs every 15s, but weather barely changes — keep
  // the cached reading and only hit Open-Meteo every WEATHER_MIN_INTERVAL_MS.
  if (weatherFetchedAt && Date.now() - weatherFetchedAt < WEATHER_MIN_INTERVAL_MS) return;
  if (!weatherCoords) weatherCoords = await geocodeLocation(bootConfig.weatherLocation);
  if (!weatherCoords) return; // geocode failed; retry next cycle
  const data = await fetchJson(
    `https://api.open-meteo.com/v1/forecast?latitude=${weatherCoords.lat}&longitude=${weatherCoords.lon}`
    + `&current=temperature_2m,apparent_temperature,weather_code`
    + `&daily=weather_code,temperature_2m_max,temperature_2m_min&forecast_days=8&timezone=auto`,
  );
  const cur = data?.current;
  if (!cur || typeof cur.temperature_2m !== 'number') return; // keep last good reading
  const [condition, icon] = WEATHER_CODES[cur.weather_code] ?? ['', '•'];

  // Next 7 days (daily[0] is today, which we already show as "current" above).
  const daily = data?.daily;
  const forecast = [];
  if (daily && Array.isArray(daily.time)) {
    for (let i = 1; i < daily.time.length && forecast.length < 7; i++) {
      const [, dayIcon] = WEATHER_CODES[daily.weather_code?.[i]] ?? ['', '•'];
      forecast.push({
        day: new Date(`${daily.time[i]}T00:00:00`).toLocaleDateString('en-GB', { weekday: 'short' }),
        icon: dayIcon,
        hi: Math.round(daily.temperature_2m_max?.[i]),
        lo: Math.round(daily.temperature_2m_min?.[i]),
      });
    }
  }

  agendaState.weather = {
    temp: Math.round(cur.temperature_2m),
    feels: Math.round(cur.apparent_temperature),
    condition,
    icon,
    label: weatherCoords.label,
    forecast,
  };
  weatherFetchedAt = Date.now(); // only on success, so failures retry on the next cycle
}

function publishAgenda() {
  agendaRevision += 1;
  agendaState.revision = agendaRevision;
  const payload = JSON.stringify(composeAgenda());
  for (const res of agendaClients) {
    try {
      res.write(`event: agenda\ndata: ${payload}\n\n`);
    } catch {
      agendaClients.delete(res);
    }
  }
}

async function refreshAgenda() {
  agendaState.date = agendaDate();
  const [eventList, todoList] = await Promise.all([
    fetchClaraJson('/api/events'),
    fetchClaraJson('/api/todos?done=false'),
    refreshWeather(),
  ]);

  // Each section updates only if its fetch succeeded — a transient Clara hiccup
  // keeps the last good values rather than blanking the panel.
  if (eventList && Array.isArray(eventList.events)) {
    agendaState.events = agendaEvents(eventList.events);
  }
  if (todoList && Array.isArray(todoList.todos)) {
    agendaState.todos = todoList.todos
      .slice(0, AGENDA_MAX_TODOS)
      .map(t => ({ title: typeof t.title === 'string' ? t.title : '', priority: t.priority || 'normal' }));
  }

  agendaState.updatedAt = Date.now();
  publishAgenda();
}

async function runAgendaPoller() {
  for (;;) {
    try {
      await refreshAgenda();
    } catch (error) {
      console.warn('Agenda refresh failed:', error instanceof Error ? error.message : String(error));
    }
    await new Promise(resolve => setTimeout(resolve, AGENDA_POLL_MS));
  }
}

async function runAssistantActivityBridge() {
  let lastSeq = Number.MAX_SAFE_INTEGER;
  let lastErrorMessage = '';
  for (;;) {
    try {
      const response = await fetch(activityStreamUrl(lastSeq), {
        headers: { [SERVICE_TOKEN_HEADER]: await serviceAuthToken() },
      });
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
  runAgendaPoller();
}

if (bootConfig.vitalsTargets.length > 0) {
  runVitalsPoller();
}

server.listen(PORT, HOST, () => {
  console.log(`Clara Avatar Kiosk → http://${HOST}:${PORT}`);
  if (bootConfig.activityBridgeEnabled) console.log(`Clara activity bridge → ${bootConfig.claraActivityUrl}`);
});
