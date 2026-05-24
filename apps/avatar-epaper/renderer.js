/**
 * Clara Avatar e-paper renderer.
 *
 * Static by design: no CSS transitions, frame cycling, drift, glitch, heartbeat,
 * status strip, or token matrix. The panel only sees Clara's current avatar
 * frame and the token stream.
 */

const {
  maskColor: MASK_COLOR,
  expressionsUrl: EXPRESSIONS_URL,
  pollIntervalMs: POLL_INTERVAL_MS,
  textPollIntervalMs: TEXT_POLL_INTERVAL_MS = 500,
} = window.__CONFIG__;

const FRAME_COUNT = 9;
const FRAME_HEIGHT = 400;

const divA = document.getElementById('div-a');
const divB = document.getElementById('div-b');
const streamTitleEl = document.getElementById('stream-title');
const streamTextEl = document.getElementById('stream-text');

document.documentElement.style.backgroundColor = MASK_COLOR;
document.documentElement.style.scrollBehavior = 'auto';
document.body.style.backgroundColor = MASK_COLOR;
for (const div of [divA, divB]) {
  div.style.backgroundColor = MASK_COLOR;
  div.style.transition = 'none';
  div.style.animation = 'none';
  div.style.transform = 'none';
}

const imageCache = new Map();
const loadingPromises = new Map();
let latestRevision = -1;
let lastExpression = '';
let lastValueKey = '';
let pollInFlight = false;
let latestTextRevision = -1;
let textPollInFlight = false;
let textPollTimer = null;
let textReconnectTimer = null;
let textEventSource = null;

function yForFrame(frame) {
  return -(frame * FRAME_HEIGHT);
}

function frameForValue(value) {
  const clamped = Math.max(0, Math.min(1, value));
  return Math.round(clamped * (FRAME_COUNT - 1));
}

function valueSpecFor(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const frame = frameForValue(value);
    return { key: String(value), frame };
  }

  if (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'number' &&
    typeof value[1] === 'number' &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1])
  ) {
    const low = Math.min(value[0], value[1]);
    const high = Math.max(value[0], value[1]);
    const minFrame = frameForValue(low);
    const maxFrame = frameForValue(high);
    return {
      key: JSON.stringify([low, high]),
      frame: Math.round((minFrame + maxFrame) / 2),
    };
  }

  return null;
}

function getExpressionUrl(name) {
  return `${EXPRESSIONS_URL}${name}.png`;
}

function preloadImage(name) {
  const url = getExpressionUrl(name);
  if (imageCache.has(name)) return Promise.resolve(url);
  if (loadingPromises.has(name)) return loadingPromises.get(name);

  const promise = new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      imageCache.set(name, url);
      loadingPromises.delete(name);
      resolve(url);
    };
    img.onerror = () => {
      loadingPromises.delete(name);
      reject(new Error(`Failed to load: ${url}`));
    };
    img.src = url;
  });

  loadingPromises.set(name, promise);
  return promise;
}

function renderAvatar(expression, frame) {
  const url = imageCache.get(expression);
  if (!url) return;

  divA.style.transition = 'none';
  divA.style.animation = 'none';
  divA.style.transform = 'none';
  divA.style.opacity = '1';
  divA.style.zIndex = '1';
  divA.style.backgroundImage = `url('${url}')`;
  divA.style.backgroundPositionX = 'center';
  divA.style.backgroundPositionY = `${yForFrame(frame)}px`;

  divB.style.transition = 'none';
  divB.style.animation = 'none';
  divB.style.transform = 'none';
  divB.style.opacity = '0';
  divB.style.zIndex = '0';
  divB.style.backgroundImage = '';
  divB.style.backgroundPositionX = 'center';
  divB.style.backgroundPositionY = '0px';

  lastExpression = expression;
}

async function setExpression(expression, value, revision = null) {
  const valueSpec = valueSpecFor(value);
  if (!valueSpec) return;
  if (Number.isInteger(revision) && revision < latestRevision) return;

  try {
    await preloadImage(expression);
  } catch (err) {
    console.error(err);
    return;
  }

  if (Number.isInteger(revision) && revision < latestRevision) return;
  lastValueKey = valueSpec.key;
  renderAvatar(expression, valueSpec.frame);
}

function normalizeSegmentKind(kind) {
  return ['chat', 'user', 'reasoning', 'task', 'tool', 'status'].includes(kind) ? kind : 'chat';
}

const MARKDOWN_ALLOWED_TAGS = [
  'a', 'blockquote', 'br', 'code', 'del', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'hr', 'li', 'ol', 'p', 'pre', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul',
];
const MARKDOWN_ALLOWED_ATTR = ['href', 'title'];

function renderMarkdown(target, text) {
  const parser = window.marked;
  const sanitizer = window.DOMPurify;
  if (!parser || !sanitizer) {
    target.textContent = text;
    return;
  }

  try {
    const html = typeof parser.parse === 'function'
      ? parser.parse(text, { gfm: true, breaks: true, silent: true })
      : parser(text, { gfm: true, breaks: true, silent: true });
    target.innerHTML = sanitizer.sanitize(html, {
      ALLOWED_TAGS: MARKDOWN_ALLOWED_TAGS,
      ALLOWED_ATTR: MARKDOWN_ALLOWED_ATTR,
    });
    for (const link of target.querySelectorAll('a[href]')) {
      link.rel = 'noreferrer noopener';
      link.target = '_blank';
    }
  } catch (err) {
    console.warn('Markdown render error:', err.message);
    target.textContent = text;
  }
}

function scrollTextStreamToEnd() {
  if (!streamTextEl) return;
  streamTextEl.scrollTop = streamTextEl.scrollHeight;
}

function renderTextStream(textState = {}) {
  if (!streamTitleEl || !streamTextEl) return;
  streamTitleEl.textContent = textState.title || '';
  streamTextEl.replaceChildren();
  const segments = Array.isArray(textState.segments) && textState.segments.length > 0
    ? textState.segments
    : [{ kind: 'chat', text: textState.text || '' }];

  for (const segment of segments) {
    if (!segment?.text) continue;
    const block = document.createElement('div');
    block.className = `token token-${normalizeSegmentKind(segment.kind)}`;
    renderMarkdown(block, segment.text);
    streamTextEl.append(block);
  }
  scrollTextStreamToEnd();
}

function handleTextState(textState) {
  if (!textState || typeof textState !== 'object') return;
  const revision = Number.isInteger(textState.revision) ? textState.revision : null;
  if (revision !== null) {
    if (revision <= latestTextRevision) return;
    latestTextRevision = revision;
  }
  renderTextStream(textState);
}

async function pollText() {
  if (textPollInFlight) return;
  textPollInFlight = true;
  try {
    const res = await fetch('/text', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    handleTextState(await res.json());
  } catch (err) {
    console.warn('Text poll error:', err.message);
  } finally {
    textPollInFlight = false;
  }
}

function startTextPolling() {
  if (textPollTimer) return;
  pollText();
  textPollTimer = setInterval(pollText, TEXT_POLL_INTERVAL_MS);
}

function stopTextPolling() {
  if (!textPollTimer) return;
  clearInterval(textPollTimer);
  textPollTimer = null;
}

function connectTextEvents() {
  if (!('EventSource' in window)) {
    startTextPolling();
    return;
  }

  clearTimeout(textReconnectTimer);
  if (textEventSource) textEventSource.close();

  textEventSource = new EventSource('/text/events');
  textEventSource.addEventListener('text', (event) => {
    try {
      const data = JSON.parse(event.data);
      handleTextState(data.text);
      stopTextPolling();
    } catch (err) {
      console.warn('Text event error:', err.message);
    }
  });
  textEventSource.onerror = () => {
    if (textEventSource) textEventSource.close();
    textEventSource = null;
    startTextPolling();
    textReconnectTimer = setTimeout(connectTextEvents, 2000);
  };
}

async function pollStatus() {
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const res = await fetch('/status', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data = await res.json();
    const valueSpec = data ? valueSpecFor(data.value) : null;
    if (!data || typeof data.expression !== 'string' || !valueSpec) return;

    const revision = Number.isInteger(data.revision) ? data.revision : null;
    if (revision !== null) {
      if (revision <= latestRevision) return;
      latestRevision = revision;
    } else if (data.expression === lastExpression && valueSpec.key === lastValueKey) {
      return;
    }

    await setExpression(data.expression, data.value, revision);
  } catch (err) {
    console.warn('Poll error:', err.message);
  } finally {
    pollInFlight = false;
  }
}

function startPolling() {
  pollStatus();
  setInterval(pollStatus, POLL_INTERVAL_MS);
}

async function init() {
  await setExpression('idle', 0, 0);
  latestRevision = Math.max(latestRevision, 0);
  startPolling();
  connectTextEvents();
}

init().catch((err) => {
  console.error('Renderer init failed:', err);
});
