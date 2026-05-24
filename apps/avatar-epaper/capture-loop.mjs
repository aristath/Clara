import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import sharp from 'sharp';
import {
  HEIGHT,
  WIDTH,
  countChangedPixels,
  dirtyRects,
  rectPayloads,
  rgbToGray4,
} from './epaper-diff.mjs';

const DIR = fileURLToPath(new URL('.', import.meta.url));
const WORKER_PATH = join(DIR, 'epd4in26-worker.py');
const DEFAULT_CAPTURE_TIMEOUT_MS = 4000;
const DEFAULT_DISPLAY_UPDATE_TIMEOUT_MS = 20000;
const WORKER_STOP_TIMEOUT_MS = 1500;

export function createEpaperCaptureLoop(config, { appUrl }) {
  const captureConfig = normalizeCaptureConfig(config);
  const display = new DisplayWorker(captureConfig);
  const status = {
    ok: true,
    running: false,
    width: WIDTH,
    height: HEIGHT,
    captureIntervalMs: captureConfig.captureIntervalMs,
    displayMode: captureConfig.displayMode,
    captureTimeoutMs: captureConfig.captureTimeoutMs,
    displayUpdateTimeoutMs: captureConfig.displayUpdateTimeoutMs,
    establishPanelOnStart: captureConfig.establishPanelOnStart,
    framesCaptured: 0,
    updatesSent: 0,
    rectsSent: 0,
    changedPixels: 0,
    lastRects: [],
    lastActivation: '',
    lastError: '',
    browser: '',
    worker: display.status,
  };

  let browser = null;
  let page = null;
  let timer = null;
  let captureBusy = false;
  let displayBusy = false;
  let latestFrame = null;
  let displayedFrame = null;
  let lastFailedFrame = null;
  let displayError = '';

  async function start() {
    if (status.running) return;
    status.running = true;
    timer = setInterval(() => {
      void captureTick();
    }, captureConfig.captureIntervalMs);
    void captureTick();
  }

  async function stop() {
    status.running = false;
    if (timer) clearInterval(timer);
    timer = null;
    await closeBrowser();
    await display.stop();
  }

  async function captureTick() {
    if (!status.running || captureBusy) return;
    captureBusy = true;
    try {
      const screenshot = await captureScreenshot(appUrl);
      const { data, info } = await sharp(screenshot)
        .resize(WIDTH, HEIGHT, { fit: 'fill' })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      if (info.width !== WIDTH || info.height !== HEIGHT || info.channels !== 3) {
        throw new Error(`unexpected screenshot shape ${info.width}x${info.height}x${info.channels}`);
      }
      latestFrame = rgbToGray4(data);
      status.framesCaptured += 1;
      status.ok = displayError === '';
      status.lastError = displayError;
      void flushDisplay();
    } catch (error) {
      status.ok = false;
      status.lastError = error instanceof Error ? error.message : String(error);
      await closeBrowser();
    } finally {
      captureBusy = false;
    }
  }

  async function captureScreenshot(url) {
    if (!browser || !page) {
      const executablePath = chromiumExecutable(captureConfig.browserPath);
      status.browser = executablePath;
      browser = await chromium.launch({
        executablePath,
        headless: true,
        timeout: captureConfig.captureTimeoutMs,
        args: ['--disable-dev-shm-usage', '--disable-gpu', '--no-sandbox'],
      });
      page = await browser.newPage({
        viewport: { width: WIDTH, height: HEIGHT },
        deviceScaleFactor: 1,
        colorScheme: 'light',
      });
      page.setDefaultTimeout(captureConfig.captureTimeoutMs);
      page.setDefaultNavigationTimeout(captureConfig.captureTimeoutMs);
      await page.goto(url, { waitUntil: 'load', timeout: captureConfig.captureTimeoutMs });
    }
    await refreshPageState(page, captureConfig.captureTimeoutMs);
    return await page.screenshot({
      type: 'png',
      clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT },
      animations: 'disabled',
      scale: 'css',
      timeout: captureConfig.captureTimeoutMs,
    });
  }

  async function flushDisplay() {
    if (displayBusy || !latestFrame) return;

    const targetFrame = Buffer.from(latestFrame);
    if (!displayedFrame) {
      if (!captureConfig.establishPanelOnStart) {
        displayedFrame = targetFrame;
        lastFailedFrame = null;
        status.changedPixels = 0;
        status.lastRects = [];
        return;
      }
      await sendDisplayUpdate(targetFrame, dirtyRects(null, targetFrame), countChangedPixels(null, targetFrame));
      return;
    }
    if (displayedFrame && targetFrame.equals(displayedFrame)) return;
    if (lastFailedFrame && targetFrame.equals(lastFailedFrame)) return;

    const rects = dirtyRects(displayedFrame, targetFrame);
    const changedPixels = countChangedPixels(displayedFrame, targetFrame);
    if (rects.length === 0) {
      displayedFrame = targetFrame;
      status.changedPixels = 0;
      status.lastRects = [];
      return;
    }

    await sendDisplayUpdate(targetFrame, rects, changedPixels);
  }

  async function sendDisplayUpdate(targetFrame, rects, changedPixels) {
    displayBusy = true;
    const activation = 'partial';
    try {
      await display.update(rectPayloads(targetFrame, rects), activation);
      displayedFrame = targetFrame;
      lastFailedFrame = null;
      displayError = '';
      status.updatesSent += 1;
      status.rectsSent += rects.length;
      status.changedPixels = changedPixels;
      status.lastRects = rects;
      status.lastActivation = activation;
      status.ok = true;
      status.lastError = '';
    } catch (error) {
      displayError = error instanceof Error ? error.message : String(error);
      status.ok = false;
      status.lastError = displayError;
      status.changedPixels = changedPixels;
      status.lastRects = rects;
      lastFailedFrame = targetFrame;
      await display.stop();
    } finally {
      displayBusy = false;
      if (latestFrame && latestFrame !== targetFrame) void flushDisplay();
    }
  }

  async function closeBrowser() {
    page = null;
    if (browser) {
      const current = browser;
      browser = null;
      await settleWithin(current.close().catch(() => {}), captureConfig.captureTimeoutMs);
    }
  }

  return { start, stop, status };
}

export function chromiumExecutable(configuredPath = '') {
  const candidates = [
    configuredPath,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean);
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error('Chromium executable not found');
  return found;
}

function normalizeCaptureConfig(config) {
  const captureIntervalMs = Number(config.captureIntervalMs);
  if (!Number.isFinite(captureIntervalMs) || captureIntervalMs <= 0) {
    throw new Error('epaper.captureIntervalMs must be a positive number');
  }
  const displayMode = String(config.displayMode || 'hardware');
  if (displayMode !== 'hardware' && displayMode !== 'log') {
    throw new Error('epaper.displayMode must be hardware or log');
  }
  const browserPath = typeof config.browserPath === 'string' ? config.browserPath : '';
  const pythonPath = typeof config.pythonPath === 'string' && config.pythonPath ? config.pythonPath : 'python3';
  const configuredCaptureTimeoutMs = Number(config.captureTimeoutMs);
  const captureTimeoutMs = Number.isFinite(configuredCaptureTimeoutMs) && configuredCaptureTimeoutMs > 0
    ? configuredCaptureTimeoutMs
    : Math.max(1000, Math.min(DEFAULT_CAPTURE_TIMEOUT_MS, captureIntervalMs - 500));
  const configuredDisplayUpdateTimeoutMs = Number(config.displayUpdateTimeoutMs);
  const displayUpdateTimeoutMs = Number.isFinite(configuredDisplayUpdateTimeoutMs) && configuredDisplayUpdateTimeoutMs > 0
    ? configuredDisplayUpdateTimeoutMs
    : DEFAULT_DISPLAY_UPDATE_TIMEOUT_MS;
  const establishPanelOnStart = config.establishPanelOnStart !== false;
  return {
    captureIntervalMs,
    captureTimeoutMs,
    displayUpdateTimeoutMs,
    establishPanelOnStart,
    displayMode,
    browserPath,
    pythonPath,
  };
}

async function settleWithin(promise, timeoutMs) {
  let timeout = null;
  try {
    await Promise.race([
      promise,
      new Promise((resolve) => {
        timeout = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function refreshPageState(page, timeoutMs) {
  await page.evaluate(async () => {
    const tasks = [];
    if (typeof window.pollStatus === 'function') tasks.push(window.pollStatus());
    if (typeof window.pollText === 'function') tasks.push(window.pollText());
    await Promise.all(tasks);
  });
  await page.waitForTimeout(Math.min(250, timeoutMs));
}

class DisplayWorker {
  constructor(config) {
    this.config = config;
    this.child = null;
    this.pending = new Map();
    this.nextId = 1;
    this.stdout = '';
    this.stopping = false;
    this.status = {
      running: false,
      mode: config.displayMode,
      lastError: '',
      lastResponse: null,
    };
  }

  async start() {
    if (this.config.displayMode === 'log' || this.child) {
      this.status.running = this.config.displayMode === 'log';
      return;
    }

    this.child = spawn(this.config.pythonPath, ['-u', WORKER_PATH], {
      cwd: DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.status.running = true;
    this.status.lastError = '';

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => this.handleStdout(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      const message = chunk.trim();
      if (message) this.status.lastError = message;
    });
    this.child.on('exit', (code, signal) => {
      const expected = this.stopping;
      this.stopping = false;
      const message = `display worker exited: ${signal || code}`;
      this.status.running = false;
      this.status.lastError = expected ? '' : message;
      this.child = null;
      for (const { reject } of this.pending.values()) reject(new Error(message));
      this.pending.clear();
    });
  }

  async restart() {
    await this.stop();
    await this.start();
  }

  async stop() {
    if (!this.child) {
      this.status.running = false;
      return;
    }
    const child = this.child;
    this.child = null;
    this.stopping = true;
    child.kill('SIGTERM');
    let exited = false;
    await settleWithin(new Promise((resolve) => {
      child.once('exit', () => {
        exited = true;
        resolve();
      });
    }), WORKER_STOP_TIMEOUT_MS);
    if (!exited) child.kill('SIGKILL');
    this.status.running = false;
  }

  async update(rects, activation = 'partial') {
    if (this.config.displayMode === 'log') {
      this.status.lastResponse = { ok: true, rects: rects.length, activation, mode: 'log' };
      return this.status.lastResponse;
    }
    await this.start();
    if (!this.child?.stdin?.writable) throw new Error('display worker is not writable');

    const id = this.nextId;
    this.nextId += 1;
    const command = { id, type: 'update', width: WIDTH, height: HEIGHT, activation, rects };
    const line = `${JSON.stringify(command)}\n`;
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        if (this.child) this.child.kill('SIGTERM');
        reject(new Error(`display worker update timed out after ${this.config.displayUpdateTimeoutMs}ms`));
      }, this.config.displayUpdateTimeoutMs);
      const settle = (callback) => (value) => {
        clearTimeout(timeout);
        callback(value);
      };
      this.pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
      this.child.stdin.write(line, (error) => {
        if (!error) return;
        this.pending.delete(id);
        clearTimeout(timeout);
        reject(error);
      });
    });
  }

  handleStdout(chunk) {
    this.stdout += chunk;
    let newline = this.stdout.indexOf('\n');
    while (newline !== -1) {
      const line = this.stdout.slice(0, newline).trim();
      this.stdout = this.stdout.slice(newline + 1);
      if (line) this.handleLine(line);
      newline = this.stdout.indexOf('\n');
    }
  }

  handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.status.lastError = line;
      return;
    }
    this.status.lastResponse = message;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (message.ok) pending.resolve(message);
    else pending.reject(new Error(message.error || 'display worker failed'));
  }
}
