import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';
import { createClara } from '../src/application.js';
import { audioExtension } from '../src/audio.js';
import { until } from 'clara-chat/test/helpers.js';

function silentWav() {
  const samples = 24000 * 2, wave = Buffer.alloc(44 + samples * 2);
  wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(24000, 24); wave.writeUInt32LE(48000, 28); wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
  wave.write('data', 36); wave.writeUInt32LE(samples * 2, 40); return wave;
}

test('chat listening controls retain modes, mark ASR input, and autoplay new browser speech once', { timeout: 25000 }, async t => {
  let focus, pendingSpeech = false, acknowledged = 0;
  const claims = [], jobs = new Map();
  const upstream = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer controlled-audio');
    let input;
    if (req.method === 'POST') { let raw = ''; for await (const chunk of req) raw += chunk; input = JSON.parse(raw); }
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/listening') res.end(JSON.stringify({ physicalEnabled: true, desired: { mode: 'wake' }, focus,
      state: { phase: focus?.paused ? 'paused' : 'listening', mode: focus?.mode } }));
    else if (req.url === '/api/listening/claim') {
      claims.push(input); focus = input.target ? { ...input, sessionId: input.target, expiresAt: Date.now() + 15000 } : null;
      res.end(JSON.stringify({ accepted: true }));
    } else if (req.url.startsWith('/api/events?')) res.end(JSON.stringify({ events: pendingSpeech ? [{ id: 'spoken-one', type: 'transcript', data: { text: 'A controlled spoken message.' } }] : [] }));
    else if (req.url === '/api/events/spoken-one/ack') { pendingSpeech = false; acknowledged++; res.end('{}'); }
    else if (req.url === '/api/jobs' && input) {
      const job = { id: input.id, operation: input.operation, status: 'succeeded', output: { path: '/controlled/speech.wav' } };
      jobs.set(job.id, job); res.end(JSON.stringify(job));
    } else if (req.url.endsWith('/output')) { res.setHeader('Content-Type', 'audio/wav'); res.end(silentWav()); }
    else { const job = jobs.get(req.url.split('/').at(-1)); res.statusCode = job ? 200 : 404; res.end(JSON.stringify(job ?? { error: 'Not found' })); }
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  t.after(() => { upstream.closeAllConnections(); return new Promise(resolve => upstream.close(resolve)); });
  const root = await mkdtemp(join(tmpdir(), 'clara-voice-')); t.after(() => rm(root, { recursive: true, force: true }));
  const defaults = join(root, 'defaults'); await mkdir(defaults);
  const audio = { baseUrl: `http://127.0.0.1:${upstream.address().port}`, token: 'controlled-audio', autoPlay: true, listeningEnabled: false };
  await writeFile(join(defaults, 'settings.json'), JSON.stringify({ claraAudio: audio }));
  const peer = fileURLToPath(import.meta.resolve('clara-chat/test/fixture-rpc.js'));
  const app = await createClara({ dataRoot: root, piDefaultsDir: defaults, host: '127.0.0.1', tasks: { enabled: false }, modules: { audio: { enabled: true } } },
    { spawn: (_binary, args, options) => spawn(process.execPath, [peer, ...args], { ...options, env: { ...options.env, PI_CODING_AGENT_DIR: options.cwd } }) });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening'); t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const setup = await fetch(base + '/api/auth/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'owner', password: 'controlled password' }) });
  const [name, value] = setup.headers.get('set-cookie').split(';')[0].split('=');
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } }); await context.addCookies([{ name, value, url: base }]);
  const page = await context.newPage(); page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    window.speechPlays = 0; const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () { if (this.matches('.generated-media audio')) { this.muted = true; window.speechPlays++; } return play.call(this); };
  });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(base);
  const microphone = page.getByRole('button', { name: 'Voice controls', exact: true });
  await microphone.waitFor();
  assert.equal(await page.locator('#voice-controls').isVisible(), false);
  assert.equal(await microphone.evaluate(node => node.previousElementSibling.id), 'attach');
  assert.ok(await microphone.evaluate(node => node.getBoundingClientRect().width / parseFloat(getComputedStyle(document.documentElement).fontSize) <= 1.5));
  assert.ok(await microphone.locator('svg').evaluate(node => node.getBoundingClientRect().width / parseFloat(getComputedStyle(document.documentElement).fontSize) <= 1));
  assert.ok(await microphone.evaluate(node => {
    const icon = node.querySelector('svg').getBoundingClientRect(), attach = document.querySelector('#attach').getBoundingClientRect();
    return Math.abs(icon.y + icon.height / 2 - attach.y - attach.height / 2) < 1;
  }), 'The microphone must align vertically with the attachment button');
  const composerHeight = await page.locator('#composer').evaluate(node => node.getBoundingClientRect().height);
  await microphone.click();
  await page.locator('#voice-controls:popover-open').waitFor();
  assert.equal(await page.locator('#composer').evaluate(node => node.getBoundingClientRect().height), composerHeight);
  await page.getByRole('button', { name: 'Listen here', exact: true }).click();
  await page.getByRole('button', { name: 'Pause listening', exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('chat'), null, 'Voice must work on the root chat URL');
  assert.equal(focus.mode, 'wake');
  await page.getByLabel('Listening mode', { exact: true }).selectOption('always-on');
  await page.waitForFunction(() => document.querySelector('#voice-controls select').value === 'always-on' && !document.querySelector('#voice-controls button').disabled);
  assert.equal(focus.mode, 'always-on');
  await page.getByRole('button', { name: 'Pause listening', exact: true }).click();
  await page.getByRole('button', { name: 'Resume listening', exact: true }).waitFor(); assert.equal(focus.paused, true);
  await page.getByRole('button', { name: 'Resume listening', exact: true }).click();
  await page.getByRole('button', { name: 'Pause listening', exact: true }).waitFor();
  pendingSpeech = true;
  await page.locator('.message-user').filter({ hasText: 'A controlled spoken message.' }).waitFor();
  assert.match(await page.locator('.message-user').filter({ hasText: 'A controlled spoken message.' }).innerText(), /\[Spoken message transcribed from audio\. Recognition may contain errors\.\]/);
  assert.equal(acknowledged, 1);
  const hub = [...app.contexts.values()][0].hub, chat = hub.defaultChat;
  const tools = new Map(); audioExtension({ getSettings: () => ({ claraAudio: audio }), registerTool: tool => tools.set(tool.name, tool) });
  const result = await tools.get('generate_speech').execute('voice-result', { text: 'Controlled answer.' }, new AbortController().signal);
  chat.publish({ type: 'tool_execution_start', toolCallId: 'voice-result', toolName: 'generate_speech', args: { text: 'Controlled answer.' } });
  chat.publish({ type: 'tool_execution_end', toolCallId: 'voice-result', result, isError: false });
  await page.waitForFunction(() => document.querySelector('.generated-media audio')?.currentTime > 0 && window.speechPlays === 1);
  await page.waitForFunction(() => document.querySelector('#voice-controls output').textContent === 'Speaking');
  assert.equal(focus.paused, true, 'Listening must pause during browser speech');
  assert.equal(hub.saved.listening.paused, false, 'Playback must not change the user’s pause preference');
  chat.publish({ type: 'tool_execution_update', toolCallId: 'unrelated', partialResult: { content: [] } });
  assert.equal(await page.evaluate(() => window.speechPlays), 1);
  await page.waitForFunction(() => document.querySelector('.generated-media audio')?.ended);
  await page.waitForFunction(() => document.querySelector('#voice-controls output').textContent === 'Listening');
  await until(() => focus?.paused === false, 'Listening did not resume after speech');
  assert.equal(focus.paused, false);
  await page.reload();
  await page.locator('.generated-media audio').waitFor();
  assert.equal(await page.evaluate(() => window.speechPlays), 0, 'Loading history must not autoplay old speech');
  await microphone.click();
  assert.equal(await page.getByLabel('Listening mode', { exact: true }).inputValue(), 'always-on');
  await page.getByLabel('Listening mode', { exact: true }).selectOption('disabled');
  await page.getByRole('button', { name: 'Listen here', exact: true }).waitFor();
  assert.equal(focus, null);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#voice-controls').isVisible(), false);
  assert.equal(jobs.size, 1); assert.deepEqual(errors, []);
});
