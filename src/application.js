import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createApplication } from 'clara-chat/src/server.js';
import { Accounts, cookieToken, sessionCookie, problem } from './accounts.js';
import { Profiles, expand } from './profiles.js';
import { createTasks } from './tasks.js';
import { MediaLibrary } from './media-library.js';
import { Settings } from './settings.js';
import { createDesktop } from './desktop.js';
import { sharedDirectory } from './preferences.js';
import { createServer } from 'node:http';
import QRCode from 'qrcode';
import { subconsciousEnabled, subconsciousClient, stopSubconscious, configureModules } from './modules.js';
import { readScratchpad, scratchpadPath, addNote, editNote, removeNote } from 'pi-scratchpad/store';
import { inspectTasks } from './task-inspector.js';
import { Gate } from '../packages/pi-subconscious/src/gate.js';
import { startService } from '../packages/pi-subconscious/src/service.js';

const publicDir = new URL('../public/', import.meta.url);
const chatPublic = new URL('../public/', import.meta.resolve('clara-chat/src/server.js'));
const json = (response, status, value) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(value)); };
const redirect = (response, path) => { response.writeHead(303, { Location: path }); response.end(); };
export async function body(request, form = false) {
  if (!form && !String(request.headers['content-type']).startsWith('application/json')) throw problem(415, 'Send a JSON request.');
  let raw = '';
  for await (const chunk of request) { raw += chunk; if (Buffer.byteLength(raw) > 1024 * 1024) throw problem(413, 'This request exceeds 1 MiB.'); }
  if (form) return Object.fromEntries(new URLSearchParams(raw));
  try { return JSON.parse(raw); } catch { throw problem(400, 'Provide valid JSON.'); }
}

export async function createClara(input, dependencies = {}) {
  const config = { ...input, dataRoot: expand(input.dataRoot ?? '~/.clara'),
    defaultSoul: input.defaultSoul ?? fileURLToPath(new URL('../defaults/SOUL.md', import.meta.url)) };
  config.piDefaultsDir = sharedDirectory(config);
  config.configPath = input.configPath ?? join(config.dataRoot,'config.json');
  await configureModules(config);
  const accounts = new Accounts(config.dataRoot, dependencies.auth);
  await accounts.initialize();
  const profiles = new Profiles(config), contexts = new Map();
  const subconsciousServices = new Map();
  // One shared background queue serializes subconscious turns and scheduled
  // tasks among themselves. Foreground busy claims arrive event-driven from the
  // pi-subconscious extension inside each Pi worker (web and SSH alike); chat
  // prompts are never held back — the model backend queues concurrent inference.
  const background = new Gate();
  let startingSubconscious = Promise.resolve();
  let tasks;
  try { tasks = await createTasks(config, accounts, profiles, background); }
  catch (error) { console.error(`Scheduled tasks could not start: ${error.message}. Frontend chats remain available.`); }
  let app;
  const identity = request => accounts.authenticate(cookieToken(request));
  const desktop = createDesktop(config, identity);
  async function requireIdentity(request) {
    const active = await identity(request);
    if (!active) throw problem(401, 'Sign in to Clara.');
    return active;
  }
  async function userContext(user) {
    const key = `${user.id}:${user.admin}`;
    if (!contexts.has(key)) {
      const pending = profiles.context(user).then(async context => {
        try {
          const client = subconsciousClient(context);
          if (subconsciousEnabled(config)) {
            if (!subconsciousServices.has(user.id)) {
              try {
                const { clients } = await client.call('status');
                for (const { id, ...data } of clients) background.update(id, data);
              } catch (error) { if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error; }
              await stopSubconscious(client);
              subconsciousServices.set(user.id, await startService(client.config, {
                gate: background, enqueueTask: tasks && ((name, key) => tasks.request(user.id, name, key)),
              }));
            }
          }
          else await stopSubconscious(client);
        } catch (error) {
          console.error(`Subconscious for ${user.id}: ${error.message}. Existing data has been preserved.`);
          context.integrationWarning = [context.integrationWarning, 'Subconscious is temporarily unavailable.'].filter(Boolean).join(' ');
        }
        return context;
      }).catch(error => { contexts.delete(key); throw error; });
      contexts.set(key, pending);
    }
    const context = await contexts.get(key);
    if (context.integrationWarning) contexts.delete(key);
    return context;
  }
  const media = new MediaLibrary(profiles, userContext);
  let reloadTimer;
  const settings = new Settings(config,profiles,accounts,() => {
    if(reloadTimer)return;
    const apply = async () => {
      reloadTimer=undefined;
      try {
        const hubs=[...app.contexts.values()].map(c=>c.hub);
        const busy=()=>hubs.some(h=>[...h.workers].some(c=>c.state.busy||c.state.compacting||c.booting||c.starting||c.submissions.size||Object.values(c.state.queue??{}).some(q=>q?.length)||Object.values(c.state.dialogs??{}).some(d=>!d.answer)));
        const privateBusy=[...subconsciousServices.values()].some(service=>service.coordinator.gate.active||service.coordinator.store.list().some(row=>row.inProgress));
        if(busy()||privateBusy||tasks?.running){reloadTimer=setTimeout(apply,500);return;}
        if(input.onReload)for(const hub of hubs){hub.closing=true;for(const chat of hub.workers)chat.closing=true;}
        await input.onReload?.();settings.pending=false;
      }catch(error){console.error('Settings reload: '+error.message);reloadTimer=setTimeout(apply,1000);}
    };
    reloadTimer=setTimeout(apply,500);
  });
  const fileAssets = new Map([
    ['/account.css', ['account.css', 'text/css']], ['/auth.js', ['auth.js', 'text/javascript']],
    ['/account.js', ['account.js', 'text/javascript']], ['/identity.js', ['identity.js', 'text/javascript']],
    ['/media-library.css', ['media-library.css', 'text/css']], ['/media-library.js', ['media-library.js', 'text/javascript']],
    ['/media-library.bundle.js', ['media-library.bundle.js', 'text/javascript']],
    ['/settings.js',['settings.js','text/javascript']], ['/settings.css',['settings.css','text/css']],
    ['/editor.js',['editor.js','text/javascript']],
    ['/voice.js',['voice.js','text/javascript']],
    ['/connect.js', ['connect.js', 'text/javascript']],
  ]);
  async function html(response, name) {
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; media-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    if(name==='settings.html')response.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; media-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(await readFile(new URL(name, publicDir), 'utf8'));
  }
  async function handleRequest(request, response, url) {
    try {
      const path = url.pathname, method = request.method;
      if (fileAssets.has(path) && method === 'GET') {
        const [file, type] = fileAssets.get(path);
        response.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` }); response.end(await readFile(new URL(file, publicDir))); return true;
      }
      if (path === '/health' && method === 'GET') { json(response, 200, { status: 'ok', revision: config.revision ?? null }); return true; }
      if (path === '/api/auth/status' && method === 'GET') {
        const token = cookieToken(request), status = await accounts.status(token);
        if (status.user) response.setHeader('Set-Cookie', sessionCookie(request, token));
        json(response, 200, status); return true;
      }
      if (path === '/api/auth/setup' && method === 'POST') {
        if (!(await accounts.status('')).setupRequired) throw problem(403, 'Initial setup is complete. Sign in with an existing account.');
        const result = await accounts.create(await body(request));
        response.setHeader('Set-Cookie', sessionCookie(request, result.token));
        json(response, 201, { user: result.user }); return true;
      }
      if (path === '/api/auth/login' && method === 'POST') {
        const result = await accounts.login(await body(request), request.socket.remoteAddress);
        response.setHeader('Set-Cookie', sessionCookie(request, result.token));
        json(response, 200, { user: result.user }); return true;
      }
      // Android keeps a Keystore key and obtains one-use browser handoffs using
      // the same challenge/proof contract as the legacy wrapper.
      if (path === '/api/mobile/challenge' && method === 'POST') { json(response, 200, await accounts.challenge(await body(request))); return true; }
      if (path === '/api/mobile/authenticate' && method === 'POST') { json(response, 200, await accounts.prove(await body(request))); return true; }
      if (path === '/api/mobile/session' && method === 'POST') {
        const input = await body(request, String(request.headers['content-type']).startsWith('application/x-www-form-urlencoded'));
        const token = await accounts.redeem(input.handoff);
        response.setHeader('Set-Cookie', sessionCookie(request, token)); redirect(response, '/'); return true;
      }
      const image = path.match(/^\/services\/images\/jobs\/([a-zA-Z0-9_-]+)\/(image|video)$/);
      if (image && ['GET', 'HEAD'].includes(method)) {
        const service = config.imageWorkbench;
        if (!service?.baseUrl || !service.adminToken) throw problem(503, 'Image Workbench is not configured.');
        const upstream = await fetch(service.baseUrl.replace(/\/+$/, '') + `/api/jobs/${image[1]}/${image[2]}`, {
          method, headers: { Authorization: 'Bearer ' + service.adminToken, ...(request.headers.range ? { Range: request.headers.range } : {}) },
          redirect: 'error', signal: AbortSignal.timeout(30000),
        });
        for (const header of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (upstream.headers.has(header)) response.setHeader(header, upstream.headers.get(header));
        response.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        response.writeHead(upstream.status);
        if (method === 'HEAD' || !upstream.body) response.end(); else await pipeline(Readable.fromWeb(upstream.body), response);
        return true;
      }
      const active = await identity(request);
      if (path === '/login' && method === 'GET') {
        if (active) redirect(response, '/'); else await html(response, 'login.html'); return true;
      }
      if (!active) {
        if (method === 'GET' && (['/', '/account', '/connect', '/android.apk', '/media', '/services/audio', '/services/audio/'].includes(path)||path.startsWith('/settings'))) redirect(response, '/login');
        else json(response, 401, { error: 'Sign in to Clara.' });
        return true;
      }
      response.setHeader('Set-Cookie', sessionCookie(request, cookieToken(request)));
      if (path === '/services/audio' || path.startsWith('/services/audio/')) {
        if (!active.user.admin) throw problem(403, 'Administrator access required.');
        if (path === '/services/audio') { redirect(response, '/services/audio/'); return true; }
        const service = (await settings.shared()).claraAudio;
        if (!service?.baseUrl || !service.token) throw problem(503, 'The audio app is not configured.');
        const target = path.slice('/services/audio'.length) + url.search;
        if (target.startsWith('/api/session')) throw problem(405, 'Use Clara to sign in or out.');
        const controller = new AbortController();
        response.once('close', () => controller.abort());
        const headers = { Authorization: 'Bearer ' + service.token };
        for (const header of ['content-type', 'range', 'accept']) if (request.headers[header]) headers[header] = request.headers[header];
        const upstream = await fetch(service.baseUrl.replace(/\/+$/, '') + target, {
          method, headers, redirect: 'error', signal: controller.signal,
          ...(!['GET', 'HEAD'].includes(method) ? { body: request, duplex: 'half' } : {}),
        });
        if (upstream.status === 401) throw problem(503, 'The audio app credential needs repair.');
        for (const header of ['content-type', 'content-range', 'accept-ranges', 'cache-control', 'content-security-policy']) if (upstream.headers.has(header)) response.setHeader(header, upstream.headers.get(header));
        if (target === '/' && method === 'GET') {
          const document = (await upstream.text()).replace('<head>', '<head><base href="/services/audio/"><meta name="audio-login" content="/login">');
          response.setHeader('Content-Security-Policy', (upstream.headers.get('content-security-policy') ?? "default-src 'self'").replace("base-uri 'none'", "base-uri 'self'"));
          response.writeHead(upstream.status); response.end(document);
        } else {
          if (upstream.headers.has('content-length')) response.setHeader('Content-Length', upstream.headers.get('content-length'));
          response.writeHead(upstream.status);
          if (method === 'HEAD' || !upstream.body) response.end(); else await pipeline(Readable.fromWeb(upstream.body), response);
        }
        return true;
      }
      if(path==='/settings'||path.startsWith('/settings/')){await html(response,'settings.html');return true;}
      if(await settings.handle(request,response,url,active.user,body))return true;
      if (path === '/media' && method === 'GET'&&!url.searchParams.has('source')) { await html(response, 'media-library.html'); return true; }
      if (path.startsWith('/api/media') && await media.handle(request, response, url, active.user, body)) return true;
      if (['/inner-life/tasks', '/inner-life/tasks/conversation'].includes(path)) {
        if (method !== 'GET') throw problem(405, 'Use GET.');
        const id = path.endsWith('/conversation') ? url.searchParams.get('id') : null;
        if (path.endsWith('/conversation') && !id) throw problem(400, 'Choose a task session.');
        json(response, 200, await inspectTasks(profiles, active.user, tasks, id, url.searchParams.get('offset'))); return true;
      }
      if (path === '/inner-life/scratchpad') {
        if (config.modules?.scratchpad?.enabled !== true) throw problem(409, 'The scratchpad module is disabled in Clara configuration.');
        const { workspace, guard } = await profiles.initialize(active.user);
        await guard.path('.scratchpad.json', true);
        if (method === 'GET') json(response, 200, await readScratchpad(await scratchpadPath(workspace)));
        else if (method === 'POST') {
          const input = await body(request);
          if (!input || !['create', 'edit', 'delete'].includes(input.action)) throw problem(400, 'Choose create, edit or delete.');
          if (input.action !== 'create' && (!Number.isSafeInteger(input.id) || input.id < 1)) throw problem(400, 'Choose a valid note id.');
          if (input.action !== 'delete' && (typeof input.content !== 'string' || !input.content.trim())) throw problem(400, 'Enter note content.');
          const result = input.action === 'create' ? await addNote(workspace, input.content)
            : input.action === 'edit' ? await editNote(workspace, input.id, input.content) : await removeNote(workspace, input.id);
          json(response, 200, result);
        } else throw problem(405, 'Use GET or POST.');
        return true;
      }
      if (path.startsWith('/inner-life/subconscious') && !subconsciousEnabled(config)) {
        json(response, 409, { error: 'The subconscious module is disabled in Clara configuration.' }); return true;
      }
      if (path.startsWith('/inner-life/presence') && config.modules?.presence?.enabled !== true) {
        json(response, 409, { error: 'The presence module is disabled in Clara configuration.' }); return true;
      }
      if (path === '/api/desktop' && method === 'GET') { json(response, 200, await desktop.available(active.user)); return true; }
      if (path === '/api/auth/logout' && method === 'POST') {
        await accounts.logout(active);
        response.setHeader('Set-Cookie', sessionCookie(request, ''));
        await app?.recheckConnections(); json(response, 200, { ok: true }); return true;
      }
      if (path === '/api/mobile/pair' && method === 'POST') {
        if (!config.publicUrl) throw problem(503, 'Configure Clara’s public HTTPS address first.');
        const origin = new URL(config.publicUrl);
        if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw problem(503, 'Clara’s public address must be an HTTPS origin.');
        const pair = await accounts.pair(active);
        const uri = 'clara://pair?' + new URLSearchParams({ url: origin.origin, token: pair.token, exp: String(pair.expiresAt) });
        json(response, 201, { uri, expiresAt: pair.expiresAt, qr: await QRCode.toString(uri, { type: 'svg', margin: 2 }) }); return true;
      }
      if (path === '/api/accounts') {
        if (method === 'GET') json(response, 200, { users: await accounts.list(active) });
        else if (method === 'POST') json(response, 201, await accounts.create(await body(request), active));
        else throw problem(405, 'Use GET or POST.');
        return true;
      }
      const account = path.match(/^\/api\/accounts\/([a-z0-9_-]+)$/);
      if (account && method === 'PATCH') {
        const updated = await accounts.update(active, account[1], await body(request));
        await app?.recheckConnections(); json(response, 200, { user: updated }); return true;
      }
      if (path === '/account' && method === 'GET') { await html(response, 'account.html'); return true; }
      if (path === '/connect' && method === 'GET') { await html(response, 'connect.html'); return true; }
      if (path === '/android.apk' && method === 'GET') {
        let apk;
        try { apk = await readFile(join(config.dataRoot, 'shared/android/Clara.apk')); }
        catch (error) { if (error.code === 'ENOENT') throw problem(404, 'The Android app has not been installed on this server.'); throw error; }
        response.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Disposition': 'attachment; filename="Clara.apk"', 'Content-Length': apk.length }); response.end(apk); return true;
      }
      if (path === '/' && method === 'GET') {
        let document = await readFile(new URL('index.html', chatPublic), 'utf8');
        document = document.replace('</head>', `<meta name="clara-user" content="${active.user.id}"><script type="module" src="/identity.js"></script></head>`);
        response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob: https: http:; media-src 'self' data: blob: https: http:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(document); return true;
      }
      return false;
    } catch (error) {
      request.resume();
      if (response.headersSent) response.destroy(); else json(response, error.status ?? 503, { error: error.message });
      return true;
    }
  }
  app = await createApplication({ ...config, handleRequest,
    // WebView posts its one-use handoff from an initially empty document.
    // This endpoint authenticates the handoff, never an ambient login cookie.
    allowCrossOriginRequest: request => request.method === 'POST' && request.url.split('?')[0] === '/api/mobile/session' &&
      (!request.headers.origin || request.headers.origin === 'null' || request.headers.origin === config.publicUrl),
    authorizeConnection: async request => !!await identity(request),
    handleUpgrade: desktop.handleUpgrade,
    resolveContext: async request => {
      const { user } = await requireIdentity(request);
      return userContext(user);
    },
  }, dependencies);
  settings.context = async user => app.contextFor(await userContext(user));
  // Reuse the existing tunnel's private origin port for this same application.
  const tunnel = config.tunnelPort === undefined ? undefined : createServer((request, response) => {
    request.claraSecure = true;
    app.server.emit('request', request, response);
  });
  tunnel?.on('upgrade', (...args) => app.server.emit('upgrade', ...args));
  app.server.once('listening', () => {
    tunnel?.listen(config.tunnelPort, '::1');
    startingSubconscious = (async () => {
      for (const user of Object.values((await accounts.read()).users)) {
        if (!user.disabled) await userContext(user).catch(error => console.error(`Subconscious for ${user.id}: ${error.message}`));
      }
      tasks?.start();
    })().catch(error => console.error(`Subconscious startup: ${error.message}`));
  });
  return { ...app, accounts, profiles, tasks, settings, tunnel,
    async close() {
      const tunnelClosed = tunnel ? new Promise(resolve => tunnel.close(resolve)) : Promise.resolve();
      clearTimeout(reloadTimer);
      await startingSubconscious;
      const closingSubconscious = Promise.allSettled([...subconsciousServices.values()].map(service => service.close()));
      background.stop();
      await tasks?.close();
      await app.close();
      tunnel?.closeAllConnections();
      await tunnelClosed;
      const results = await closingSubconscious;
      for (const result of results) if (result.status === 'rejected') console.error(`Subconscious shutdown: ${result.reason.message}`);
    },
  };
}
