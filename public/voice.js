const random = () => crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
const owner = document.querySelector('meta[name="clara-user"]')?.content ?? '';
const prefix = `clara-user:${owner}:audio-`;
const clientId = sessionStorage.getItem(prefix + 'client') ?? random();
sessionStorage.setItem(prefix + 'client', clientId);
let sequence = Number(sessionStorage.getItem(prefix + 'sequence')) || 0, state, busy = false, refreshPending = false, lastChat, claim = true, leased = false;
const microphone = document.createElement('button'); microphone.id = 'voice-trigger'; microphone.type = 'button'; microphone.hidden = true;
microphone.setAttribute('aria-label', 'Voice controls'); microphone.setAttribute('aria-expanded', 'false');
microphone.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8"/></svg>';
const controls = document.createElement('div'); controls.id = 'voice-controls'; controls.popover = 'auto'; controls.setAttribute('aria-label', 'Voice controls');
microphone.popoverTargetElement = controls;
const toggle = document.createElement('button'); toggle.type = 'button';
const mode = document.createElement('select'); mode.setAttribute('aria-label', 'Listening mode');
for (const [value, text] of [['disabled', 'Off'], ['wake', 'Wake word'], ['always-on', 'Everything']]) mode.add(new Option(text, value));
const status = document.createElement('output'); status.setAttribute('aria-live', 'polite');
const preview = document.createElement('output'); preview.id = 'voice-preview'; preview.hidden = true; preview.setAttribute('aria-label', 'Live voice transcript');
const error = document.createElement('p'); error.id = 'voice-error'; error.hidden = true; error.setAttribute('role', 'alert');
controls.append(toggle, mode, status, preview, error);
document.querySelector('#attach').after(microphone); document.body.append(controls);
function positionControls() {
  const bounds = microphone.getBoundingClientRect(), rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
  controls.style.left = `${Math.max(.5, Math.min(bounds.left / rem, innerWidth / rem - 12.5))}rem`;
  controls.style.bottom = `${(innerHeight - bounds.top) / rem + .375}rem`;
}
controls.addEventListener('toggle', event => { microphone.setAttribute('aria-expanded', String(event.newState === 'open')); if (event.newState === 'open') positionControls(); });
window.addEventListener('resize', () => { if (controls.matches(':popover-open')) positionControls(); });
const playing = () => [...document.querySelectorAll('.generated-media audio')].some(audio => !audio.paused && !audio.ended);
const currentChat = () => document.querySelector('#conversation')?.dataset.sessionKey;
function feedback(text = '') { error.textContent = text; error.hidden = !text; }
async function request(path, options) {
  const response = await fetch('/api/audio/' + path, options), data = await response.json();
  if (!response.ok) throw new Error(data.error ?? 'Audio is unavailable.');
  return data;
}
function focus(input = {}, keepalive = false) {
  sessionStorage.setItem(prefix + 'sequence', String(++sequence));
  return request('focus', { method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive,
    body: JSON.stringify({ chat: currentChat(), clientId, sequence, claim, playback: playing(), ...input }) });
}
function render() {
  microphone.hidden = !state?.available;
  if (microphone.hidden) { if (controls.matches(':popover-open')) controls.hidePopover(); return; }
  mode.value = state.mode;
  const active = state.mode !== 'disabled';
  toggle.textContent = !active || !state.owned ? 'Listen here' : state.paused ? 'Resume listening' : 'Pause listening';
  toggle.disabled = mode.disabled = busy || !currentChat();
  const phases = { starting: 'Starting microphone…', recording: 'Transcribing…', transcribing: 'Finishing transcript…', error: 'Microphone unavailable' };
  status.textContent = !active ? '' : playing() ? 'Speaking' : state.paused ? 'Listening paused' : phases[state.status?.phase] ?? (state.owned ? state.mode === 'wake' ? 'Listening for wake word' : 'Listening' : 'Listening in another tab');
  status.hidden = !status.textContent;
  preview.textContent = state.status?.partial ?? ''; preview.hidden = !preview.textContent;
  if (state.status?.error || state.status?.warning) feedback(state.status.error || state.status.warning);
  microphone.dataset.state = error.hidden ? !active ? 'off' : state.paused ? 'paused' : 'listening' : 'error';
  microphone.title = error.hidden ? status.textContent || 'Voice controls' : error.textContent;
}
async function release() {
  if (!leased) return;
  leased = false;
  try { await focus({ release: true }, true); } catch { /* The existing lease expires if the network is unavailable. */ }
}
async function tick(change) {
  if (busy) { refreshPending = true; return; }
  if (document.hidden || !document.hasFocus() || document.querySelector('#conversation')?.hidden || !currentChat()) { await release(); return; }
  busy = true; render();
  try {
    const chat = currentChat();
    if (chat !== lastChat) { claim = true; lastChat = chat; }
    state = await request('state?' + new URLSearchParams({ chat, clientId }));
    if (change || state.available && state.mode !== 'disabled') {
      state = await focus(change);
      leased = state.accepted && state.mode !== 'disabled';
      if (state.accepted) claim = false;
    } else await release();
    feedback();
  } catch (e) { feedback(e.message); }
  finally { busy = false; render(); if (refreshPending) { refreshPending = false; void tick(); } }
}
toggle.onclick = () => { claim = true; void tick(state?.mode !== 'disabled' && state?.owned ? { paused: !state.paused } : { mode: state?.mode !== 'disabled' ? state.mode : state?.defaultMode ?? 'wake' }); };
mode.onchange = () => { claim = true; void tick({ mode: mode.value }); };
window.addEventListener('focus', () => { claim = true; void tick(); });
window.addEventListener('pagehide', () => void release());
document.addEventListener('visibilitychange', () => { claim = true; void tick(); });
for (const event of ['play', 'pause', 'ended']) document.addEventListener(event, e => { if (e.target.matches?.('.generated-media audio')) void tick(); }, true);
setInterval(() => void tick(), 1000); void tick();
