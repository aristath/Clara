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
import { subconsciousEnabled, subconsciousClient, stopSubconscious } from './modules.js';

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
  const accounts = new Accounts(config.dataRoot, dependencies.auth);
  await accounts.initialize();
  const profiles = new Profiles(config), contexts = new Map();
  const subconsciousClients = new Map();
  let startingSubconscious = Promise.resolve();
  let tasks;
  try { tasks = await createTasks(config, accounts, profiles); }
  catch (error) { console.error(`Scheduled tasks could not start: ${error.message}. Frontend chats remain available.`); }
  if (tasks) config.foreground = tasks.gate;
  let app;
  const identity = request => accounts.authenticate(cookieToken(request));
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
          let client = subconsciousClients.get(user.id);
          if (!client) {
            client = subconsciousClient(context);
            subconsciousClients.set(user.id, client);
          }
          if (subconsciousEnabled(config)) await client.ensure();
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
  const fileAssets = new Map([
    ['/account.css', ['account.css', 'text/css']], ['/auth.js', ['auth.js', 'text/javascript']],
    ['/account.js', ['account.js', 'text/javascript']], ['/identity.js', ['identity.js', 'text/javascript']],
    ['/media-library.css', ['media-library.css', 'text/css']], ['/media-library.js', ['media-library.js', 'text/javascript']],
  ]);
  async function html(response, name) {
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; media-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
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
      const active = await identity(request);
      if (path === '/login' && method === 'GET') {
        if (active) redirect(response, '/'); else await html(response, 'login.html'); return true;
      }
      if (!active) {
        if (method === 'GET' && ['/', '/account', '/media'].includes(path)) redirect(response, '/login');
        else json(response, 401, { error: 'Sign in to Clara.' });
        return true;
      }
      response.setHeader('Set-Cookie', sessionCookie(request, cookieToken(request)));
      if (path === '/media' && method === 'GET') { await html(response, 'media-library.html'); return true; }
      if (path.startsWith('/api/media') && await media.handle(request, response, url, active.user, body)) return true;
      if (path.startsWith('/inner-life/subconscious') && !subconsciousEnabled(config)) {
        json(response, 409, { error: 'The subconscious module is disabled in Clara configuration.' }); return true;
      }
      if (path.startsWith('/inner-life/presence') && config.modules?.presence?.enabled !== true) {
        json(response, 409, { error: 'The presence module is disabled in Clara configuration.' }); return true;
      }
      if (path === '/api/auth/logout' && method === 'POST') {
        await accounts.logout(active);
        response.setHeader('Set-Cookie', sessionCookie(request, ''));
        await app?.recheckConnections(); json(response, 200, { ok: true }); return true;
      }
      if (path === '/api/mobile/pair' && method === 'POST') { json(response, 201, await accounts.pair(active)); return true; }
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
      if (path === '/api/profile/settings') {
        if (!['GET', 'PUT'].includes(method)) throw problem(405, 'Use GET or PUT.');
        json(response, 200, { settings: await profiles.settings(active.user, method === 'PUT' ? await body(request) : undefined) }); return true;
      }
      if (path === '/api/profile/soul') {
        if (!['GET', 'PUT'].includes(method)) throw problem(405, 'Use GET or PUT.');
        json(response, 200, { text: await profiles.soul(active.user, method === 'PUT' ? (await body(request)).text : undefined) }); return true;
      }
      if (path === '/account' && method === 'GET') { await html(response, 'account.html'); return true; }
      const image = path.match(/^\/services\/images\/jobs\/([a-zA-Z0-9_-]+)\/(image|video)$/);
      if (image && ['GET', 'HEAD'].includes(method)) {
        const context = await userContext(active.user);
        const service = (await profiles.settings(active.user)).imageWorkbench;
        const upstream = await fetch(service.baseUrl + `/api/jobs/${image[1]}/${image[2]}`, {
          method, headers: { Authorization: 'Bearer ' + service.token, ...(request.headers.range ? { Range: request.headers.range } : {}) },
          redirect: 'error', signal: AbortSignal.timeout(30000),
        });
        for (const header of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (upstream.headers.has(header)) response.setHeader(header, upstream.headers.get(header));
        response.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        response.writeHead(upstream.status);
        if (method === 'HEAD' || !upstream.body) response.end(); else await pipeline(Readable.fromWeb(upstream.body), response);
        return true;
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
    authorizeConnection: async request => !!await identity(request),
    resolveContext: async request => {
      const { user } = await requireIdentity(request);
      return userContext(user);
    },
  }, dependencies);
  app.server.once('listening', () => {
    tasks?.start();
    startingSubconscious = (async () => {
      for (const user of Object.values((await accounts.read()).users)) {
        if (!user.disabled) await userContext(user).catch(error => console.error(`Subconscious for ${user.id}: ${error.message}`));
      }
    })().catch(error => console.error(`Subconscious startup: ${error.message}`));
  });
  return { ...app, accounts, profiles, tasks,
    async close() {
      await tasks?.close();
      await app.close();
      await startingSubconscious;
      const results = await Promise.allSettled([...subconsciousClients.values()].map(stopSubconscious));
      for (const result of results) if (result.status === 'rejected') console.error(`Subconscious shutdown: ${result.reason.message}`);
    },
  };
}
