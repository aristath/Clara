import { WebSocket, WebSocketServer } from 'ws';

/**
 * The browser-facing desktop boundary. Clara authenticates each session here
 * and forwards only the verified account id to the loopback desktop bridge;
 * the bridge owns the guacamole protocol and the RDP credentials.
 */
export function createDesktop(config, identity) {
  const desktop = config.desktop;

  function problem(status, message) { return Object.assign(new Error(message), { status }); }

  async function available(user) {
    if (!desktop?.bridgeUrl || !desktop?.token) return { available: false };
    const url = new URL(`available?user=${encodeURIComponent(user.id)}`, desktop.bridgeUrl.replace(/\/+$/, '') + '/');
    const response = await fetch(url, { headers: { Authorization: `Bearer ${desktop.token}` }, signal: AbortSignal.timeout(15000) });
    if (response.status === 403) throw problem(503, 'The desktop bridge credential needs repair.');
    if (!response.ok) throw problem(503, 'Desktop access is temporarily unavailable.');
    return await response.json();
  }

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });

  function bridgeUrl(path, query) {
    const url = new URL(path, desktop.bridgeUrl.replace(/\/+$/, '') + '/');
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.search = query;
    return url;
  }

  async function handleUpgrade(request, socket, head) {
    if (new URL(request.url, 'http://localhost').pathname !== '/api/desktop/ws') return false;
    const end = status => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    try {
      const { origin, host } = request.headers;
      if (!origin || (origin !== `http://${host}` && origin !== `https://${host}`)) { end('403 Forbidden'); return true; }
      if (!desktop?.bridgeUrl || !desktop?.token) { end('503 Service Unavailable'); return true; }
      if (!await identity(request)) { end('401 Unauthorized'); return true; }
      sockets.handleUpgrade(request, socket, head, client => proxySession(client, request));
    } catch {
      if (socket.writable) end('503 Service Unavailable');
    }
    return true;
  }

  function proxySession(client, request) {
    const query = new URL(request.url, 'http://localhost').search;
    const upstream = new WebSocket(bridgeUrl('ws', query), { headers: { Authorization: `Bearer ${desktop.token}` } });
    let closed = false, heartbeat, recheck, connectTimer;
    // Client input can precede the bridge connection; keep it until the pipe opens.
    const pending = [];
    const stop = () => {
      if (closed) return;
      closed = true;
      pending.length = 0;
      clearInterval(heartbeat);
      clearInterval(recheck);
      clearTimeout(connectTimer);
    };
    client.on('message', (data, isBinary) => {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
      else if (upstream.readyState === WebSocket.CONNECTING) pending.push([data, isBinary]);
    });
    upstream.on('open', () => { for (const [data, isBinary] of pending.splice(0)) upstream.send(data, { binary: isBinary }); });
    upstream.on('message', (data, isBinary) => { if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary }); });
    upstream.on('close', (code, reason) => { stop(); client.close(code, reason.toString()); });
    upstream.on('error', () => { stop(); if (client.readyState !== WebSocket.CLOSED) client.close(1011, 'Desktop bridge unavailable'); });
    client.on('close', () => { stop(); if (upstream.readyState !== WebSocket.CLOSED) upstream.close(1000, ''); });
    client.on('error', () => {});
    connectTimer = setTimeout(() => {
      if (upstream.readyState === WebSocket.CONNECTING) { stop(); upstream.terminate(); client.close(1011, 'Desktop bridge is unavailable. Try connecting again.'); }
    }, 15000);
    // A login cookie lost mid-session ends the desktop view like the chat socket.
    recheck = setInterval(async () => {
      try { if (!await identity(request)) { stop(); upstream.close(1000, ''); client.close(4401, 'Sign in again'); } }
      catch { /* A storage outage is not a revocation. */ }
    }, 15000);
    let alive = true;
    client.on('pong', () => { alive = true; });
    heartbeat = setInterval(() => { if (!alive) return client.terminate(); alive = false; client.ping(); }, 15000);
  }

  return { available, handleUpgrade };
}
