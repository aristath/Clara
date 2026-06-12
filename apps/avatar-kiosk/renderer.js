/**
 * Clara Avatar Kiosk — Renderer
 *
 * Two stacked divs, CSS background-position for frame/drift animation,
 * CSS opacity/background-position for expression switches. Pure CSS transitions, no canvas.
 */

const {
  maskColor: MASK_COLOR,
  expressionsUrl: EXPRESSIONS_URL,
  switchMs: SWITCH_MS,
  switchTimingFunction: SWITCH_TIMING_FUNCTION,
  switchSplicePercent: SWITCH_SPLICE_PERCENT = [1.9, 7.6],
  pollIntervalMs: POLL_INTERVAL_MS,
  glitchIntervalMs: GLITCH_INTERVAL_MS,
  glitchDurationMs: GLITCH_DURATION_MS,
  glitchForceHorizontal: GLITCH_FORCE_HORIZONTAL,
  glitchForceVertical: GLITCH_FORCE_VERTICAL,
  glitchDiffPercent: GLITCH_DIFF_PERCENT,
  glitchRandomEmotion: GLITCH_RANDOM_EMOTION,
  driftEnabled: DRIFT_ENABLED,
  driftIntervalMs: DRIFT_INTERVAL_MS,
  driftPercent: DRIFT_PERCENT,
  driftDurationMs: DRIFT_DURATION_MS,
  driftTimingFunction: DRIFT_TIMING_FUNCTION,
  driftHoldMs: DRIFT_HOLD_MS,
  driftReturnMs: DRIFT_RETURN_MS,
  driftReturnTimingFunction: DRIFT_RETURN_TIMING_FUNCTION,
  horizontalDriftEnabled: HORIZONTAL_DRIFT_ENABLED = false,
  horizontalDriftIntervalMs: HORIZONTAL_DRIFT_INTERVAL_MS = [0, 0],
  horizontalDriftPercent: HORIZONTAL_DRIFT_PERCENT = [0, 0],
  horizontalDriftDurationMs: HORIZONTAL_DRIFT_DURATION_MS = [0, 0],
  horizontalDriftTimingFunction: HORIZONTAL_DRIFT_TIMING_FUNCTION = 'linear',
  snapScrollMs: SNAP_SCROLL_MS,
  snapTimingFunction: SNAP_TIMING_FUNCTION,
  snapHoldMs: SNAP_HOLD_MS,
  // apiBase prefixes the kiosk's data endpoints so the renderer can run when
  // re-hosted under another origin/path (e.g. proxied by the web app).
  apiBase: API_BASE = '',
  // avatarOnly runs just the face — skips the text/dashboard/vitals pollers for
  // a lightweight embed (e.g. the web-UI header badge).
  avatarOnly: AVATAR_ONLY = false,
} = window.__CONFIG__;

const AGENDA_POLL_INTERVAL_MS = 5000;
const TEXT_POLL_INTERVAL_MS = 500;
const MARKDOWN_ALLOWED_TAGS = [
  'a', 'blockquote', 'br', 'code', 'del', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'hr', 'li', 'ol', 'p', 'pre', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul',
];
const MARKDOWN_ALLOWED_ATTR = ['href', 'title'];

const FRAME_COUNT = 9;
const FRAMES = FRAME_COUNT - 1;

// DOM refs
const divA = document.getElementById('div-a');
const divB = document.getElementById('div-b');
const glitchDiv = document.getElementById('div-glitch');
const agendaEventsEl = document.getElementById('agenda-events');
const agendaTodosEl = document.getElementById('agenda-todos');
const agendaDateEl = document.getElementById('agenda-date');
const wxTodayEl = document.getElementById('wx-today');
const wxForecastEl = document.getElementById('wx-forecast');
const streamTextEl = document.getElementById('stream-text');
divA.style.backgroundColor = MASK_COLOR;
divB.style.backgroundColor = MASK_COLOR;
document.documentElement.style.backgroundColor = MASK_COLOR;
document.body.style.backgroundColor = MASK_COLOR;

// State
let activeDiv = null;
let phase = 'idle';
let currentExpression = null;
let currentFrame = 0;
let pending = null;
let imageCache = new Map();
let loadingPromises = new Map();
let lastExpression = null;
let lastValueKey = '';
let latestRevision = -1;
let pollInFlight = false;
let agendaPollInFlight = false;
let agendaPollTimer = null;
let agendaReconnectTimer = null;
let agendaEventSource = null;
let latestTextRevision = -1;
let textPollInFlight = false;
let textPollTimer = null;
let textReconnectTimer = null;
let textEventSource = null;
let activeValueSpec = null;
let rangeTimer = null;
let rangeDirection = 1;
let horizontalDriftX = 0;
let verticalDriftY = 0;
let verticalDriftTimer = null;
let verticalDriftReturnTimer = null;
let verticalDriftRescheduleTimer = null;
let horizontalDriftTimer = null;
let horizontalDriftTransition = null;
let verticalDriftTransition = null;
const backgroundX = new Map();
const backgroundY = new Map();

// Single unified handler ref + target, for explicit cleanup.
let phaseHandler = null;
let phaseTarget = null;

// Helpers
// yForFrame returns the background-position-y percentage (0..100) that places
// the given frame fully in view. Frame N maps to (N / 8) × 100%, since the
// sprite is a 9-cell vertical sheet rendered at background-size: 100% auto.
function yForFrame(frame) {
  return (frame / FRAMES) * 100;
}

function frameForValue(value) {
  return Math.round(value * FRAMES);
}

function valueSpecFor(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const frame = frameForValue(value);
    return { key: String(value), isRange: false, minFrame: frame, maxFrame: frame, targetFrame: frame };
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
      isRange: minFrame !== maxFrame,
      minFrame,
      maxFrame,
      targetFrame: minFrame,
    };
  }

  return null;
}

function isStaleRevision(revision) {
  return Number.isInteger(revision) && revision < latestRevision;
}

// All position/drift values are in CSS percentage units.
// • backgroundY (and verticalDriftY) are in background-position-y percent
//   (0..100 maps to top..bottom of the 9-cell sprite). One frame = 12.5%.
// • horizontalDriftX is in container-width percent, applied via transform
//   translateX. We use transform because background-size: 100% auto leaves no
//   horizontal slack for background-position-x to play in.
function setBackgroundX(div, baseX) {
  backgroundX.set(div, baseX);
  div.style.transform = `translateX(${baseX + horizontalDriftX}%)`;
}

function setBackgroundY(div, baseY) {
  backgroundY.set(div, baseY);
  div.style.backgroundPositionY = `${baseY + verticalDriftY}%`;
}

function applyDriftOffset() {
  for (const [div, baseX] of backgroundX) {
    div.style.transform = `translateX(${baseX + horizontalDriftX}%)`;
  }
  for (const [div, baseY] of backgroundY) {
    div.style.backgroundPositionY = `${baseY + verticalDriftY}%`;
  }
}

function getExpressionUrl(name) {
  return `${EXPRESSIONS_URL}${name}.png`;
}

function preloadImage(name) {
  const url = getExpressionUrl(name);
  if (imageCache.has(name)) return Promise.resolve(url);
  if (loadingPromises.has(name)) return loadingPromises.get(name);

  const p = new Promise((resolve, reject) => {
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

  loadingPromises.set(name, p);
  return p;
}

function setTransition(prop, duration, div, timingFunction) {
  if (duration <= 0) {
    clearTransition(div);
    return;
  }
  div.style.transition = `${prop} ${duration}ms ${timingFunction}`;
}

function clearTransition(div) {
  div.style.transition = 'none';
}

// Force reflow: ensures CSS changes apply instantly before animation starts.
function forceReflow(div) {
  void div.offsetHeight;
}

// Remove the active transition handler. Call before setting a new one.
function cleanupPhase() {
  if (phaseHandler && phaseTarget) {
    phaseTarget.removeEventListener('transitionend', phaseHandler);
    phaseHandler = null;
    phaseTarget = null;
  }
}

// Set up a transition handler with shared boilerplate.
// Always calls cleanupPhase() first to enforce the invariant.
// `prop` is the CSS property to listen for.
// `onDone` is called when the transition completes for the correct property.
function setupPhase(div, prop, duration, timingFunction, onDone) {
  cleanupPhase();
  setTransition(prop, duration, div, timingFunction);

  if (duration <= 0) {
    queueMicrotask(onDone);
    return;
  }

  phaseHandler = (e) => {
    if (e.propertyName !== prop) {
      // Accept shorthand: browsers may fire 'background-position' for
      // 'background-position-y' transitions.
      if (!(prop === 'background-position-y' && e.propertyName === 'background-position')) return;
    }
    cleanupPhase();
    onDone();
  };
  phaseTarget = div;
  div.addEventListener('transitionend', phaseHandler);
}

// Snap from one frame to another, one step at a time.
// Each step: scroll SNAP_SCROLL_MS, hold SNAP_HOLD_MS, repeat until target.
function snapToFrame(fromFrame, toFrame, onDone) {
  const direction = toFrame > fromFrame ? 1 : -1;
  let current = fromFrame;

  function step() {
    if (current === toFrame) {
      onDone();
      return;
    }
    current += direction;
    const targetY = yForFrame(current);
    setupPhase(activeDiv, 'background-position-y', SNAP_SCROLL_MS, SNAP_TIMING_FUNCTION, () => {
      if (current === toFrame) {
        onDone();
      } else {
        setTimeout(step, SNAP_HOLD_MS);
      }
    });
    setBackgroundY(activeDiv, targetY);
  }

  step();
}

function clearRangeTimer() {
  clearTimeout(rangeTimer);
  rangeTimer = null;
}

function scheduleRangeAnimation() {
  if (!activeValueSpec || !activeValueSpec.isRange || phase !== 'idle') return;
  if (rangeTimer) return;

  const atRangeEndpoint =
    currentFrame === activeValueSpec.minFrame ||
    currentFrame === activeValueSpec.maxFrame;
  const delay = atRangeEndpoint
    ? SNAP_HOLD_MS * randomRange(10, 40)
    : SNAP_HOLD_MS;

  rangeTimer = setTimeout(() => {
    rangeTimer = null;
    stepRangeAnimation();
  }, delay);
}

function stepRangeAnimation() {
  if (!activeValueSpec || !activeValueSpec.isRange) return;
  if (phase !== 'idle') {
    scheduleRangeAnimation();
    return;
  }

  const { minFrame, maxFrame } = activeValueSpec;
  if (currentFrame <= minFrame) rangeDirection = 1;
  if (currentFrame >= maxFrame) rangeDirection = -1;

  const targetFrame = rangeDirection > 0 ? maxFrame : minFrame;
  if (targetFrame === currentFrame) {
    scheduleRangeAnimation();
    return;
  }

  resetDrift();
  phase = 'animating';
  snapToFrame(currentFrame, targetFrame, () => {
    phase = 'idle';
    currentFrame = targetFrame;
    scheduleDrift();
    if (!drainPending()) scheduleRangeAnimation();
  });
}

// --- Phase machine ---

function startRampDown(expression, fromFrame, toFrame, targetFrame) {
  phase = 'animating';
  const startY = yForFrame(fromFrame);
  const endY = yForFrame(toFrame);

  // If already at target, skip to switch
  if (startY === endY) {
    startSwitch(expression, toFrame, targetFrame);
    return;
  }

  snapToFrame(fromFrame, toFrame, () => {
    startSwitch(expression, toFrame, targetFrame);
  });
}

function startSwitch(expression, _toFrame, targetFrame) {
  const otherDiv = activeDiv === divA ? divB : divA;
  const oldDiv = activeDiv;
  // SWITCH_SPLICE_PERCENT is expressed as % of one frame's visible height; one
  // frame is FRAMES⁻¹ of the background-position-y range, so divide to convert.
  const spliceY = pickAxisDrift(SWITCH_SPLICE_PERCENT) / FRAMES;

  // Clean up old handlers before starting new phase.
  cleanupPhase();

  // Stack the incoming expression in place; the switch is an in-place film splice.
  clearTransition(oldDiv);
  clearTransition(otherDiv);
  forceReflow(oldDiv);
  forceReflow(otherDiv);
  oldDiv.style.zIndex = '1';
  otherDiv.style.zIndex = '2';
  oldDiv.style.opacity = '1';
  otherDiv.style.opacity = '0';
  setBackgroundX(otherDiv, 0);
  setBackgroundY(otherDiv, spliceY);

  const url = imageCache.get(expression);
  if (!url) {
    // Image not in cache — shouldn't happen since setExpression preloads first.
    console.error(`Expression "${expression}" not in cache during switch`);
    phase = 'idle';
    drainPending();
    return;
  }
  otherDiv.style.backgroundImage = `url('${url}')`;

  const transition = SWITCH_MS > 0
    ? [
        `opacity ${SWITCH_MS}ms ${SWITCH_TIMING_FUNCTION}`,
        `background-position-y ${SWITCH_MS}ms ${SWITCH_TIMING_FUNCTION}`,
      ].join(', ')
    : 'none';
  oldDiv.style.transition = transition;
  otherDiv.style.transition = transition;

  function finishSwitch() {
    cleanupPhase();
    clearTransition(oldDiv);
    clearTransition(otherDiv);
    oldDiv.style.opacity = '0';
    oldDiv.style.zIndex = '0';
    otherDiv.style.opacity = '1';
    otherDiv.style.zIndex = '1';
    setBackgroundX(oldDiv, 0);
    setBackgroundY(oldDiv, 0);
    currentExpression = expression;
    currentFrame = 0;
    activeDiv = otherDiv; // swap roles

    startRampUp(expression, 0, targetFrame);
  }

  if (SWITCH_MS <= 0) {
    oldDiv.style.opacity = '0';
    otherDiv.style.opacity = '1';
    setBackgroundY(otherDiv, 0);
    queueMicrotask(finishSwitch);
    return;
  }

  phaseHandler = (e) => {
    if (e.propertyName !== 'opacity') return;
    finishSwitch();
  };
  phaseTarget = otherDiv;
  otherDiv.addEventListener('transitionend', phaseHandler);

  forceReflow(otherDiv);
  oldDiv.style.opacity = '0';
  setBackgroundY(oldDiv, -spliceY);
  otherDiv.style.opacity = '1';
  setBackgroundY(otherDiv, 0);
}

function startRampUp(expression, fromFrame, toFrame) {
  const startY = yForFrame(fromFrame);
  const endY = yForFrame(toFrame);

  if (startY === endY) {
    phase = 'idle';
    currentExpression = expression;
    currentFrame = toFrame;
    scheduleDrift();
    if (!drainPending()) scheduleRangeAnimation();
    return;
  }

  snapToFrame(fromFrame, toFrame, () => {
    phase = 'idle';
    currentExpression = expression;
    currentFrame = toFrame;
    scheduleDrift();
    if (!drainPending()) scheduleRangeAnimation();
  });
}

// Single pending item: last request wins. Acceptable for kiosk use.
function drainPending() {
  if (pending) {
    const next = pending;
    pending = null;
    setExpression(next.expression, next.value, next.revision);
    return true;
  }
  return false;
}

// --- Main entry point ---

async function setExpression(expression, value, revision = null) {
  const valueSpec = valueSpecFor(value);
  if (!valueSpec) return;

  // Ensure image is loaded
  try {
    await preloadImage(expression);
  } catch (err) {
    console.error(err);
    return;
  }

  if (isStaleRevision(revision)) return;

  // If currently animating, queue pending and move on.
  // The image was already preloaded above.
  if (phase === 'animating') {
    pending = { expression, value, revision };
    return;
  }

  clearRangeTimer();
  activeValueSpec = valueSpec;

  // Same expression: direct vertical transition
  if (expression === currentExpression) {
    let frame = valueSpec.targetFrame;
    if (valueSpec.isRange) {
      if (currentFrame < valueSpec.minFrame) frame = valueSpec.minFrame;
      else if (currentFrame > valueSpec.maxFrame) frame = valueSpec.maxFrame;
      else frame = currentFrame;
    }

    if (frame === currentFrame) {
      scheduleDrift();
      scheduleRangeAnimation();
      return;
    }

    resetDrift();
    phase = 'animating';
    snapToFrame(currentFrame, frame, () => {
      phase = 'idle';
      currentExpression = expression;
      currentFrame = frame;
      scheduleDrift();
      if (!drainPending()) scheduleRangeAnimation();
    });
    return;
  }

  // Different expression: three-phase. frame is the target intensity frame.
  resetDrift();
  startRampDown(expression, currentFrame, 0, valueSpec.targetFrame);
}

// --- Glitch ---

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randomRange(min, max) {
  return min + Math.random() * (max - min);
}

// Pick a value near `base` at a distance of `diff`, clamped to [min, max].
// Randomly goes above or below base.
function pickWithDiff(base, diff, min, max) {
  const up = Math.random() < 0.5;
  let val = up ? base + diff : base - diff;
  // Clamp; if clamped to one side, try the other direction.
  if (val < min || val > max) {
    val = up ? base - diff : base + diff;
  }
  return Math.max(min, Math.min(max, val));
}

// --- Film Drift ---

function applyDriftTransitions() {
  const transitions = [horizontalDriftTransition, verticalDriftTransition].filter(Boolean);
  const transition = transitions.length ? transitions.join(', ') : 'none';
  divA.style.transition = transition;
  divB.style.transition = transition;
}

function setHorizontalDrift(x, duration, easing) {
  horizontalDriftTransition = duration > 0
    ? `transform ${duration}ms ${easing}`
    : null;
  applyDriftTransitions();
  horizontalDriftX = x;
  applyDriftOffset();
}

function setVerticalDrift(y, duration, easing) {
  verticalDriftTransition = duration > 0
    ? `background-position-y ${duration}ms ${easing}`
    : null;
  applyDriftTransitions();
  verticalDriftY = y;
  applyDriftOffset();
}

function rangeHasDrift(range) {
  return range[0] !== 0 || range[1] !== 0;
}

function pickAxisDrift(range) {
  if (!rangeHasDrift(range)) return 0;
  const magnitude = randomRange(range[0], range[1]);
  return (Math.random() < 0.5 ? -1 : 1) * magnitude;
}

function scheduleDrift() {
  scheduleVerticalDrift();
  scheduleHorizontalDrift();
}

function scheduleVerticalDrift() {
  if (!DRIFT_ENABLED || !rangeHasDrift(DRIFT_PERCENT)) return;
  if (verticalDriftTimer || verticalDriftReturnTimer || verticalDriftRescheduleTimer) return;
  const delay = randomRange(DRIFT_INTERVAL_MS[0], DRIFT_INTERVAL_MS[1]);
  verticalDriftTimer = setTimeout(() => {
    verticalDriftTimer = null;
    triggerVerticalDrift();
  }, delay);
}

function triggerVerticalDrift() {
  if (phase !== 'idle') {
    scheduleVerticalDrift();
    return;
  }

  // DRIFT_PERCENT is in "% of one frame visible height"; divide by FRAMES to
  // express the same offset in background-position-y % (one frame = 12.5%).
  const offset = pickAxisDrift(DRIFT_PERCENT) / FRAMES;
  const driftDuration = randomRange(DRIFT_DURATION_MS[0], DRIFT_DURATION_MS[1]);
  const driftHold = randomRange(DRIFT_HOLD_MS[0], DRIFT_HOLD_MS[1]);
  const returnDuration = randomRange(DRIFT_RETURN_MS[0], DRIFT_RETURN_MS[1]);

  setVerticalDrift(offset, driftDuration, DRIFT_TIMING_FUNCTION);
  verticalDriftReturnTimer = setTimeout(() => {
    verticalDriftReturnTimer = null;
    setVerticalDrift(0, returnDuration, DRIFT_RETURN_TIMING_FUNCTION);
    verticalDriftRescheduleTimer = setTimeout(() => {
      verticalDriftRescheduleTimer = null;
      scheduleVerticalDrift();
    }, returnDuration);
  }, driftDuration + driftHold);
}

function scheduleHorizontalDrift() {
  if (!HORIZONTAL_DRIFT_ENABLED || !rangeHasDrift(HORIZONTAL_DRIFT_PERCENT)) return;
  if (horizontalDriftTimer) return;
  const delay = randomRange(HORIZONTAL_DRIFT_INTERVAL_MS[0], HORIZONTAL_DRIFT_INTERVAL_MS[1]);
  horizontalDriftTimer = setTimeout(() => {
    horizontalDriftTimer = null;
    triggerHorizontalDrift();
  }, delay);
}

function triggerHorizontalDrift() {
  if (phase !== 'idle') {
    scheduleHorizontalDrift();
    return;
  }

  // HORIZONTAL_DRIFT_PERCENT is in % of container width — applied directly
  // via transform translateX, so no unit conversion is needed.
  const offset = pickAxisDrift(HORIZONTAL_DRIFT_PERCENT);
  const duration = randomRange(HORIZONTAL_DRIFT_DURATION_MS[0], HORIZONTAL_DRIFT_DURATION_MS[1]);

  setHorizontalDrift(offset, duration, HORIZONTAL_DRIFT_TIMING_FUNCTION);
  horizontalDriftTimer = setTimeout(() => {
    horizontalDriftTimer = null;
    scheduleHorizontalDrift();
  }, duration);
}

function clearVerticalDriftTimers() {
  clearTimeout(verticalDriftTimer);
  clearTimeout(verticalDriftReturnTimer);
  clearTimeout(verticalDriftRescheduleTimer);
  verticalDriftTimer = null;
  verticalDriftReturnTimer = null;
  verticalDriftRescheduleTimer = null;
}

function resetDrift() {
  clearVerticalDriftTimers();
  horizontalDriftTransition = null;
  verticalDriftTransition = null;
  applyDriftTransitions();
  if (verticalDriftY !== 0) {
    verticalDriftY = 0;
    applyDriftOffset();
  }
}

function scheduleGlitch() {
  const delay = randomInt(GLITCH_INTERVAL_MS[0], GLITCH_INTERVAL_MS[1]);
  setTimeout(triggerGlitch, delay);
}

function triggerGlitch() {
  const cached = Array.from(imageCache.keys());
  if (cached.length === 0) {
    scheduleGlitch();
    return;
  }

  const name = GLITCH_RANDOM_EMOTION
    ? cached[randomInt(0, cached.length - 1)]
    : currentExpression;
  const frame = randomInt(0, FRAME_COUNT - 1);
  const url = imageCache.get(name);

  // Random rectangle in percent coordinates (0..100 across container).
  // glitchDiffPercent constrains the distance between start and end coordinates.
  let x1, y1, x2, y2;

  const diff = GLITCH_DIFF_PERCENT
    ? randomRange(GLITCH_DIFF_PERCENT[0], GLITCH_DIFF_PERCENT[1])
    : null;

  if (GLITCH_FORCE_HORIZONTAL) {
    x1 = 0;
    x2 = 100;
    y1 = randomRange(0, 100);
    y2 = diff ? pickWithDiff(y1, diff, 0, 100) : randomRange(0, 100);
  } else if (GLITCH_FORCE_VERTICAL) {
    y1 = 0;
    y2 = 100;
    x1 = randomRange(0, 100);
    x2 = diff ? pickWithDiff(x1, diff, 0, 100) : randomRange(0, 100);
  } else {
    x1 = randomRange(0, 100);
    x2 = diff ? pickWithDiff(x1, diff, 0, 100) : randomRange(0, 100);
    y1 = randomRange(0, 100);
    y2 = diff ? pickWithDiff(y1, diff, 0, 100) : randomRange(0, 100);
  }

  // Ensure x1 < x2 and y1 < y2 (swap if needed).
  if (x1 > x2) [x1, x2] = [x2, x1];
  if (y1 > y2) [y1, y2] = [y2, y1];

  // Position overlay background so the random frame shows, clipped to the rectangle.
  glitchDiv.style.backgroundImage = `url('${url}')`;
  glitchDiv.style.transition = 'none';
  glitchDiv.style.backgroundPositionY = `${yForFrame(frame)}%`;
  glitchDiv.style.clipPath = `inset(${y1}% ${100 - x2}% ${100 - y2}% ${x1}%)`;
  glitchDiv.style.opacity = '1';

  setTimeout(() => {
    glitchDiv.style.opacity = '0';
    scheduleGlitch();
  }, randomInt(GLITCH_DURATION_MS[0], GLITCH_DURATION_MS[1]));
}

function agendaEl(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

// ── Activity / token stream (the "watch Clara think" feed, at the bottom) ─────

function normalizeSegmentKind(kind) {
  return ['chat', 'user', 'reasoning', 'task', 'tool', 'status'].includes(kind) ? kind : 'chat';
}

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
  requestAnimationFrame(() => {
    streamTextEl.scrollTop = streamTextEl.scrollHeight;
  });
}

function renderTextStream(textState = {}) {
  if (!streamTextEl) return;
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
    const res = await fetch(`${API_BASE}/text`, { cache: 'no-store' });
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

  textEventSource = new EventSource(`${API_BASE}/text/events`);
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

function renderWeather(weather) {
  if (wxTodayEl) {
    wxTodayEl.replaceChildren();
    if (weather && typeof weather.temp === 'number') {
      wxTodayEl.append(
        agendaEl('div', 'wx-t-icon', weather.icon || ''),
        agendaEl('div', 'wx-t-temp', `${weather.temp}°`),
        agendaEl('div', 'wx-t-cond', weather.condition || ''),
      );
    }
  }
  if (wxForecastEl) {
    wxForecastEl.replaceChildren();
    const days = weather && Array.isArray(weather.forecast) ? weather.forecast : [];
    for (const d of days) {
      const day = agendaEl('div', 'wx-day');
      day.append(agendaEl('div', 'wx-day-label', d.day || ''), agendaEl('div', 'wx-day-icon', d.icon || ''));
      const temps = agendaEl('div', 'wx-day-temps');
      temps.append(agendaEl('span', 'wx-day-hi', `${d.hi}°`), document.createTextNode(' '), agendaEl('span', 'wx-day-lo', `${d.lo}°`));
      day.append(temps);
      wxForecastEl.append(day);
    }
  }
}

function renderAgenda(state = {}) {
  if (agendaDateEl) {
    agendaDateEl.textContent = state.date ? `${state.date.weekday} ${state.date.label}` : '—';
  }

  renderWeather(state.weather);

  if (agendaEventsEl) {
    agendaEventsEl.replaceChildren();
    const events = state.events || [];
    let lastDay = null;
    for (const event of events) {
      if (event.day !== lastDay) {
        lastDay = event.day;
        agendaEventsEl.append(agendaEl('div', 'agenda-subhead', event.day === 'tomorrow' ? 'Tomorrow' : 'Today'));
      }
      const row = agendaEl('div', 'agenda-row event-row');
      row.append(agendaEl('span', 'event-time', event.time), agendaEl('span', 'event-title', event.title));
      agendaEventsEl.append(row);
    }
    if (!events.length) agendaEventsEl.append(agendaEl('div', 'agenda-empty', 'Nothing today or tomorrow.'));
  }

  if (agendaTodosEl) {
    agendaTodosEl.replaceChildren();
    for (const todo of state.todos || []) {
      const row = agendaEl('div', `agenda-row todo-row ${todo.priority || ''}`.trim());
      row.append(agendaEl('span', 'todo-box', '☐'), agendaEl('span', 'todo-title', todo.title || '(untitled)'));
      agendaTodosEl.append(row);
    }
    if (!(state.todos || []).length) agendaTodosEl.append(agendaEl('div', 'agenda-empty', 'All clear.'));
  }
}

async function pollAgenda() {
  if (agendaPollInFlight) return;
  agendaPollInFlight = true;
  try {
    const res = await fetch(`${API_BASE}/agenda`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    renderAgenda(await res.json());
  } catch (err) {
    console.warn('Agenda poll error:', err.message);
  } finally {
    agendaPollInFlight = false;
  }
}

function startAgendaPolling() {
  if (agendaPollTimer) return;
  pollAgenda();
  agendaPollTimer = setInterval(pollAgenda, AGENDA_POLL_INTERVAL_MS);
}

function stopAgendaPolling() {
  if (!agendaPollTimer) return;
  clearInterval(agendaPollTimer);
  agendaPollTimer = null;
}

function connectAgendaEvents() {
  if (!('EventSource' in window)) {
    startAgendaPolling();
    return;
  }

  clearTimeout(agendaReconnectTimer);
  if (agendaEventSource) agendaEventSource.close();

  agendaEventSource = new EventSource(`${API_BASE}/agenda/events`);
  agendaEventSource.addEventListener('agenda', (event) => {
    try {
      renderAgenda(JSON.parse(event.data));
      stopAgendaPolling();
    } catch (err) {
      console.warn('Agenda event error:', err.message);
    }
  });
  agendaEventSource.onerror = () => {
    if (agendaEventSource) agendaEventSource.close();
    agendaEventSource = null;
    startAgendaPolling();
    agendaReconnectTimer = setTimeout(connectAgendaEvents, 2000);
  };
}

async function init() {
  // Load idle expression at frame 0
  try {
    await preloadImage('idle');
  } catch (err) {
    console.error('Failed to load idle expression:', err);
    return;
  }

  const idleUrl = imageCache.get('idle');
  divA.style.backgroundImage = `url('${idleUrl}')`;
  // setBackgroundX writes the transform; no need to seed translateX manually.
  divA.style.opacity = '1';
  divB.style.opacity = '0';
  divA.style.zIndex = '1';
  divB.style.zIndex = '0';
  setBackgroundX(divA, 0);
  setBackgroundX(divB, 0);
  setBackgroundY(divA, 0);
  setBackgroundY(divB, 0);
  glitchDiv.style.backgroundPositionY = '0%';
  activeDiv = divA;
  currentExpression = 'idle';
  currentFrame = 0;
  lastExpression = 'idle';
  lastValueKey = '0';
  activeValueSpec = valueSpecFor(0);
  latestRevision = 0;

  startPolling();
  if (!AVATAR_ONLY) connectAgendaEvents();
  if (!AVATAR_ONLY) connectTextEvents();
  scheduleGlitch();
  scheduleDrift();
}

async function pollStatus() {
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const res = await fetch(`${API_BASE}/status`, { cache: 'no-store' });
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

    lastExpression = data.expression;
    lastValueKey = valueSpec.key;
    setExpression(data.expression, data.value, revision);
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

init();

// --- Dashboard (status bar + neuron pulse panel) ---

const HEARTBEAT_STALE_MS = 12000;

// Neuron panel — nothing is permanently drawn. Nodes have fixed (random per
// boot) positions but stay invisible until a pulse fires. Pulses fade fully
// in < 600ms, so no pixel stays lit; that's deliberate burn-in protection.
const NEURON_MARGIN = 16;
const PULSE_TRAVEL_MS = 300;
const NODE_FLASH_MS = 220;
const EDGE_FADE_MS = 350;
const CASCADE_PROBABILITY = 0.3;
const IDLE_SPARK_INTERVAL_MS = [2500, 9000];

const KIND_COLORS = {
  chat: '#ffffff',
  user: '#ffffff',
  reasoning: '#ffb000',
  tool: '#39d353',
  task: '#e54848',
  status: '#e54848',
};

const SVG_NS = 'http://www.w3.org/2000/svg';

const statusHeartEl = document.getElementById('status-heart');
const statusStatusEl = document.getElementById('status-status');
const statusTaskEl = document.getElementById('status-task');
const statusParamsEl = document.getElementById('status-params');
const neuronPanelEl = document.getElementById('neuron-panel');

const STATUS_COLORS = {
  thinking: { bg: '#0000cc', fg: '#ffffff' },
  tool: { bg: '#ffffff', fg: '#000000' },
  task: { bg: '#cccc00', fg: '#000000' },
  success: { bg: '#00cc00', fg: '#000000' },
  error: { bg: '#cc0000', fg: '#ffffff' },
};

const STATUS_GLYPHS = {
  thinking: '⋯',
  tool: '⚙',
  task: '▶',
  success: '✓',
  error: '✗',
};

let latestDashboard = null;
let dashboardPollInFlight = false;
let dashboardPollTimer = null;
let dashboardReconnectTimer = null;
let dashboardEventSource = null;
let heartAnimationTimer = null;
let heartStaleTimer = null;
let lastRenderedHeartbeatAt = 0;

let panelWidth = 0;
let panelHeight = 0;
let lastSeenPulseId = 0;
let idleSparkTimer = null;

function connectDashboardEvents() {
  if (!('EventSource' in window)) {
    startDashboardPolling();
    return;
  }

  clearTimeout(dashboardReconnectTimer);
  if (dashboardEventSource) dashboardEventSource.close();

  dashboardEventSource = new EventSource(`${API_BASE}/dashboard/events`);
  dashboardEventSource.addEventListener('dashboard', (event) => {
    try {
      const data = JSON.parse(event.data);
      handleDashboardState(data);
      stopDashboardPolling();
    } catch (err) {
      console.warn('Dashboard event error:', err.message);
    }
  });
  dashboardEventSource.onerror = () => {
    if (dashboardEventSource) dashboardEventSource.close();
    dashboardEventSource = null;
    startDashboardPolling();
    dashboardReconnectTimer = setTimeout(connectDashboardEvents, 2000);
  };
}

function startDashboardPolling() {
  if (dashboardPollTimer) return;
  pollDashboard();
  dashboardPollTimer = setInterval(pollDashboard, 500);
}

function stopDashboardPolling() {
  if (!dashboardPollTimer) return;
  clearInterval(dashboardPollTimer);
  dashboardPollTimer = null;
}

async function pollDashboard() {
  if (dashboardPollInFlight) return;
  dashboardPollInFlight = true;
  try {
    const res = await fetch(`${API_BASE}/dashboard`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    handleDashboardState(await res.json());
  } catch (err) {
    console.warn('Dashboard poll error:', err.message);
  } finally {
    dashboardPollInFlight = false;
  }
}

function handleDashboardState(state) {
  if (!state || typeof state !== 'object') return;
  latestDashboard = state;
  renderDashboard();
}

function renderDashboard() {
  if (!latestDashboard) return;
  renderHeart();
  renderStatusBar();
  renderPulses();
}

function renderHeart() {
  if (!latestDashboard) return;
  const now = Date.now();
  const heartbeatAt = Number(latestDashboard.lastHeartbeatAt) || 0;
  const stale = !heartbeatAt || (now - heartbeatAt) > HEARTBEAT_STALE_MS;

  scheduleHeartStaleCheck(heartbeatAt);

  if (stale) {
    clearHeartAnimation();
    hideHeart();
    return;
  }

  if (heartbeatAt !== lastRenderedHeartbeatAt) {
    lastRenderedHeartbeatAt = heartbeatAt;
    playHeartbeat();
  }
}

function scheduleHeartStaleCheck(heartbeatAt) {
  clearTimeout(heartStaleTimer);
  heartStaleTimer = null;
  if (!heartbeatAt) return;

  const delay = Math.max(0, HEARTBEAT_STALE_MS - (Date.now() - heartbeatAt) + 20);
  heartStaleTimer = setTimeout(renderHeart, delay);
}

function clearHeartAnimation() {
  clearTimeout(heartAnimationTimer);
  heartAnimationTimer = null;
}

function setHeartFrame(char, opacity, transform, fadeMs = 0) {
  statusHeartEl.textContent = char;
  statusHeartEl.style.transition = fadeMs > 0
    ? `opacity ${fadeMs}ms linear, transform ${fadeMs}ms ease-out`
    : 'none';
  statusHeartEl.style.opacity = opacity;
  statusHeartEl.style.transform = transform;
}

function hideHeart() {
  setHeartFrame(' ', '0', 'scale(1)', 0);
}

function playHeartbeat() {
  clearHeartAnimation();
  let phase = 0;
  const phases = [
    { char: '♥', duration: 150, opacity: '1', transform: 'scale(1.08)', fadeMs: 0 },
    { char: '♥', duration: 150, opacity: '0', transform: 'scale(1)', fadeMs: 150 },
    { char: '❤', duration: 250, opacity: '0.58', transform: 'scale(0.86)', fadeMs: 0 },
    { char: '❤', duration: 450, opacity: '0', transform: 'scale(1)', fadeMs: 450 },
  ];
  function tick() {
    const p = phases[phase];
    if (!p) {
      hideHeart();
      return;
    }
    setHeartFrame(p.char, p.opacity, p.transform, p.fadeMs);
    phase += 1;
    heartAnimationTimer = setTimeout(tick, p.duration);
  }
  tick();
}

function renderStatusBar() {
  if (!latestDashboard) return;
  const { status, tool, taskName, stepLabel } = latestDashboard;

  if (status === 'idle') {
    statusStatusEl.classList.remove('visible');
    statusTaskEl.classList.remove('visible');
    if (statusParamsEl) statusParamsEl.textContent = '';
    return;
  }

  const colors = STATUS_COLORS[status] || STATUS_COLORS.thinking;
  const glyph = STATUS_GLYPHS[status] || STATUS_GLYPHS.thinking;
  statusStatusEl.textContent = status === 'tool' && tool ? `${glyph} ${tool}` : glyph;
  statusStatusEl.style.background = colors.bg;
  statusStatusEl.style.color = colors.fg;
  statusStatusEl.classList.add('visible');

  if (taskName) {
    statusTaskEl.textContent = stepLabel ? `${taskName}/${stepLabel}` : taskName;
    statusTaskEl.style.background = '#cccc00';
    statusTaskEl.style.color = '#000000';
    statusTaskEl.classList.add('visible');
  } else {
    statusTaskEl.classList.remove('visible');
  }

  if (statusParamsEl) statusParamsEl.textContent = latestDashboard.stepParams || '';
}

// --- Pulse engine ---
// No graph, no adjacency. Each pulse picks two random points in the panel
// and fires between them. Cascades continue from the previous target to a
// fresh random point until probability runs out. Pure chaos by design —
// the lack of repeated geometry is also the burn-in protection.

function measurePanel() {
  if (!neuronPanelEl) return;
  const rect = neuronPanelEl.getBoundingClientRect();
  panelWidth = rect.width;
  panelHeight = rect.height;
}

function randomPoint() {
  return {
    x: NEURON_MARGIN + Math.random() * Math.max(0, panelWidth - 2 * NEURON_MARGIN),
    y: NEURON_MARGIN + Math.random() * Math.max(0, panelHeight - 2 * NEURON_MARGIN),
  };
}

function createSvgEl(name, attrs) {
  const el = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function ephemeralAdd(el, animation) {
  neuronPanelEl.appendChild(el);
  animation.finished.then(() => el.remove()).catch(() => el.remove());
}

// All movement/scale uses transform — animating SVG geometry attributes
// (cx/cy/r) via WAAPI works in Chromium but jitters under load. Transform
// is the reliable WAAPI path, so pulses always finish their journey even
// when many are in flight on the same edge.
function flashNode(pos, color) {
  const node = createSvgEl('circle', {
    cx: pos.x, cy: pos.y, r: 3, fill: color, opacity: 1,
  });
  node.style.transformOrigin = `${pos.x}px ${pos.y}px`;
  const anim = node.animate(
    [
      { opacity: 1, transform: 'scale(1)' },
      { opacity: 0, transform: 'scale(2.4)' },
    ],
    { duration: NODE_FLASH_MS, easing: 'ease-out' },
  );
  ephemeralAdd(node, anim);
}

function fireEdge(source, target, color) {
  const edge = createSvgEl('line', {
    x1: source.x, y1: source.y, x2: target.x, y2: target.y,
    stroke: color, 'stroke-width': 1, opacity: 0,
  });
  const edgeAnim = edge.animate(
    [{ opacity: 0 }, { opacity: 0.55, offset: 0.3 }, { opacity: 0 }],
    { duration: EDGE_FADE_MS, easing: 'linear' },
  );
  ephemeralAdd(edge, edgeAnim);

  const traveler = createSvgEl('circle', {
    cx: source.x, cy: source.y, r: 2.5, fill: color,
  });
  const dx = target.x - source.x;
  const dy = target.y - source.y;
  const travelAnim = traveler.animate(
    [
      { transform: 'translate(0px, 0px)' },
      { transform: `translate(${dx}px, ${dy}px)` },
    ],
    { duration: PULSE_TRAVEL_MS, easing: 'linear', fill: 'forwards' },
  );
  ephemeralAdd(traveler, travelAnim);
}

function firePulse(kind, sourcePos = null) {
  if (panelWidth <= 0 || panelHeight <= 0) {
    measurePanel();
    if (panelWidth <= 0 || panelHeight <= 0) return;
  }

  const color = KIND_COLORS[kind] || KIND_COLORS.chat;
  const source = sourcePos || randomPoint();
  const target = randomPoint();

  flashNode(source, color);
  fireEdge(source, target, color);

  setTimeout(() => {
    flashNode(target, color);
    if (Math.random() < CASCADE_PROBABILITY) {
      firePulse(kind, target);
    }
  }, PULSE_TRAVEL_MS);
}

function renderPulses() {
  if (!latestDashboard) return;
  const now = Date.now();
  const pulses = Array.isArray(latestDashboard.pulses) ? latestDashboard.pulses : [];
  for (const pulse of pulses) {
    if (pulse.id > lastSeenPulseId && pulse.expiresAt > now) {
      firePulse(pulse.kind);
      lastSeenPulseId = pulse.id;
    }
  }
}

function scheduleIdleSpark() {
  clearTimeout(idleSparkTimer);
  const delay = randomRange(IDLE_SPARK_INTERVAL_MS[0], IDLE_SPARK_INTERVAL_MS[1]);
  idleSparkTimer = setTimeout(() => {
    firePulse('chat');
    scheduleIdleSpark();
  }, delay);
}

if (!AVATAR_ONLY) {
  if (neuronPanelEl && 'ResizeObserver' in window) {
    new ResizeObserver(measurePanel).observe(neuronPanelEl);
  } else {
    window.addEventListener('resize', measurePanel);
  }

  measurePanel();
  scheduleIdleSpark();
  connectDashboardEvents();
}

// --- Cluster vitals ---
// Per-device readout (temp · cpu% · mem%) polled from the kiosk's /vitals
// aggregate. Numbers change continuously, so the panel is never truly static.

const VITALS_POLL_MS = 4000;
const vitalsPanelEl = document.getElementById('vitals-panel');

function tempColor(temp) {
  if (temp == null) return '#888888';
  if (temp >= 75) return '#e54848';
  if (temp >= 60) return '#ffb000';
  return '#39d353';
}

function metricText(value, suffix) {
  return value == null ? '—' : `${Math.round(value)}${suffix}`;
}

function vitalsCell(label, metric, offline) {
  const cell = document.createElement('div');
  cell.className = 'vitals-cell';

  const name = document.createElement('span');
  name.className = 'vitals-name';
  name.textContent = label;

  const metrics = document.createElement('span');
  metrics.className = 'vitals-metrics';
  const pct = document.createElement('span');
  pct.textContent = metricText(metric?.pct, '%');
  const temp = document.createElement('span');
  temp.textContent = metricText(metric?.temp, '°');
  if (!offline) temp.style.color = tempColor(metric?.temp ?? null);
  metrics.append(pct, temp);

  cell.append(name, metrics);
  return cell;
}

// Two rows: CPU · RAM on top, GPU · VRAM below — each cell shows % and °C.
function renderVitals(state) {
  if (!vitalsPanelEl || !state || typeof state !== 'object') return;
  vitalsPanelEl.replaceChildren();
  const offline = !state.ok;
  const rows = [
    [['CPU', state.cpu], ['RAM', state.ram]],
    [['GPU', state.gpu], ['VRAM', state.vram]],
  ];
  for (const cells of rows) {
    const row = document.createElement('div');
    row.className = offline ? 'vitals-row offline' : 'vitals-row';
    for (const [label, metric] of cells) row.append(vitalsCell(label, metric, offline));
    vitalsPanelEl.append(row);
  }
}

async function pollVitals() {
  try {
    const res = await fetch(`${API_BASE}/vitals`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    renderVitals(await res.json());
  } catch (err) {
    console.warn('Vitals poll error:', err.message);
  }
}

if (!AVATAR_ONLY && vitalsPanelEl) {
  pollVitals();
  setInterval(pollVitals, VITALS_POLL_MS);
}
