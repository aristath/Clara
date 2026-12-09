import { readdir, stat, open, unlink, mkdir, rename } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { Files } from './files.js';
import { problem } from './accounts.js';
import { serial } from './storage.js';

const types = { png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', webp:'image/webp', gif:'image/gif', avif:'image/avif', svg:'image/svg+xml', heic:'image/heic', mp4:'video/mp4', webm:'video/webm', mov:'video/quicktime', mp3:'audio/mpeg', wav:'audio/wav', ogg:'audio/ogg', m4a:'audio/mp4', flac:'audio/flac', pdf:'application/pdf', txt:'text/plain', md:'text/plain', json:'application/json', html:'text/html', csv:'text/csv', xml:'application/xml' };
const mime = name => types[extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream';
const kind = type => /^(image|audio|video)\//.test(type) ? type.split('/')[0] : 'other';
const idFor = path => Buffer.from(path).toString('base64url');
const safeName = name => typeof name === 'string' && name.trim() && Buffer.byteLength(name) <= 255 && !/[\\/\x00-\x1f\x7f]/.test(name) && !['.', '..'].includes(name);
const json = (res, status, value) => { res.writeHead(status, { 'Content-Type':'application/json', 'Cache-Control':'no-store' }); res.end(JSON.stringify(value)); };
const summary = row => { const { disk, meta, ...value } = row; return value; };

export function generatorRequest(resolved) {
  if (!resolved?.prompt) return null;
  return { prompt: resolved.prompt, model: resolved.model, ...(resolved.lowModel ? { lowModel:resolved.lowModel } : {}),
    ...resolved.settings, adapters: resolved.adapters ?? [],
    ...(resolved.references?.length ? { references:resolved.references } : {}),
    ...(resolved.startFrame ? { startFrame:generatorRequest(resolved.startFrame) } : {}) };
}

export const PER_PAGE = 60;

export class MediaLibrary {
  write = serial();
  constructor(profiles, ensureContext) { this.profiles = profiles; this.ensureContext = ensureContext; }
  async service(user, path, options = {}) {
    if (!this.profiles.config.imageWorkbench) throw problem(503, 'Image Workbench is not configured.');
    let settings = await this.profiles.settings(user);
    if (!settings.imageWorkbench?.token) { await this.ensureContext(user); settings = await this.profiles.settings(user); }
    const service = settings.imageWorkbench;
    const response = await fetch(this.profiles.config.imageWorkbench.baseUrl.replace(/\/+$/, '') + '/api/' + path, {
      ...options, headers: { 'Content-Type':'application/json', ...options.headers, Authorization:'Bearer ' + service.token },
      redirect:'error', signal:AbortSignal.timeout(45000),
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => ({}));
      throw problem(response.status, detail.error ?? 'Image Workbench is unavailable.');
    }
    return response.json();
  }
  async records(user) {
    const root = this.profiles.folder(user.id), files = new Files(root), rows = [], warnings = [];
    let labels;
    try { labels = JSON.parse((await files.read('media-library.json')).toString()); }
    catch (e) { if (e.code !== 'ENOENT') throw e; labels = {}; }
    async function list(folder) {
      try { return await readdir(await files.path(folder), { withFileTypes:true }); }
      catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    }
    const add = async (disk, meta = {}, jobId) => {
      try {
        const path = await files.path(disk), info = await stat(path);
        if (!info.isFile()) return;
        const id = idFor(disk), label = labels[id] ?? {};
        const type = label.mimeType ?? mime(disk), filename = label.filename ?? meta.label ?? basename(disk);
        rows.push({ id, disk, meta, jobId, filename, mimeType:type, kind:kind(type),
          sizeBytes:info.size, createdAt: label.createdAt ?? (Date.parse(meta.createdAt) || info.mtimeMs),
          source: jobId ? 'generated' : label.source ?? 'uploaded',
          description:label.description ?? '', people:label.people ?? [], tags:label.tags ?? [],
          url:'/api/media/' + id + '/file?profile=' + user.id, canRegenerate:!!jobId,
        });
      } catch (e) { if (e.code !== 'ENOENT') warnings.push(`Could not read ${basename(disk)}: ${e.message}`); }
    };
    // Workbench owns its job records. The library reads published outputs in place.
    const entries = await list('media'), covered = new Set();
    for (const entry of entries.filter(e => e.isFile() && e.name.endsWith('.meta.json'))) {
      try {
        const meta = JSON.parse((await files.read(join('media',entry.name))).toString());
        if (safeName(meta.output?.name)) covered.add(meta.output.name);
        if (meta.status !== 'succeeded' || !safeName(meta.output?.name)) continue;
        await add(join('media',meta.output.name),meta,meta.id);
      } catch (e) { warnings.push(`Could not read ${entry.name}: ${e.message}`); }
    }
    // A .json in the media folder is a sidecar of the media next to it — a workbench record,
    // a generation request dump, a speech request — not a file you keep in a library.
    for (const entry of entries) if (entry.isFile() && !entry.name.startsWith('.') && !entry.name.endsWith('.json') && !covered.has(entry.name)) {
      await add(join('media', entry.name));
    }
    async function uploads(folder, depth = 0) {
      if (depth > 3) return;
      const entries = await list(folder);
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'manifest.json') continue;
        const path = join(folder, entry.name);
        if (entry.isDirectory()) await uploads(path, depth + 1);
        else if (entry.isFile()) await add(path);
      }
    }
    await uploads('uploads');
    rows.sort((a,b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    return { rows, warnings, files, labels };
  }
  async record(user, id) {
    const result = await this.records(user), row = result.rows.find(row => row.id === id);
    if (!row) throw problem(404, 'This file is not in your media library.');
    return { ...result, row };
  }
  async detail(user, id) {
    const { row, labels } = await this.record(user, id);
    return { ...summary(row), request:generatorRequest(row.meta?.resolved) ?? labels[id]?.request ?? null };
  }
  async update(user, id, input) {
    return this.write(async () => {
      const { row, files, labels } = await this.record(user, id), patch = {};
      if (input.filename !== undefined) { if (!safeName(input.filename)) throw problem(400, 'Use a filename without slashes or control characters.'); patch.filename = input.filename.trim(); }
      if (input.description !== undefined) { if (typeof input.description !== 'string' || input.description.length > 20000) throw problem(400, 'Description must be text, up to 20,000 characters.'); patch.description = input.description; }
      for (const key of ['people','tags']) if (input[key] !== undefined) {
        if (!Array.isArray(input[key]) || input[key].length > 100 || input[key].some(x => typeof x !== 'string' || x.length > 255)) throw problem(400, `${key} must be a list of up to 100 short names.`);
        patch[key] = [...new Set(input[key].map(x => x.trim()).filter(Boolean))];
      }
      labels[id] = { ...labels[id], ...patch };
      await files.write('media-library.json', JSON.stringify(labels, null, 2) + '\n');
      return this.detail(user, id);
    });
  }
  async dropJob(user, jobId) {
    try { await this.service(user, 'jobs/' + encodeURIComponent(jobId), { method:'DELETE' }); return false; }
    catch (e) { if (e.status !== 404) throw e; return true; }
  }

  async remove(user, id) {
    return this.write(async () => {
      let result;
      try { result = await this.record(user, id); } catch (e) { if (e.status === 404) return; throw e; }
      const { row, files, labels } = result;
      // When the job record exists the workbench removes its own published file; when the
      // record is gone it removes nothing, so the file on disk is ours to unlink.
      const orphaned = row.jobId ? await this.dropJob(user, row.jobId) : false;
      if (!row.jobId || orphaned) await unlink(await files.path(row.disk));
      if (labels[id]) { delete labels[id]; await files.write('media-library.json', JSON.stringify(labels, null, 2) + '\n'); }
    });
  }
  async serve(request, response, user, id, url) {
    const { row, files } = await this.record(user, id);
    const file = await open(await files.path(row.disk), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      if (!info.isFile()) throw problem(404, 'File unavailable.');
      const text = url.searchParams.has('text'), limit = text ? Math.min(info.size, 65536) : info.size;
      let start = 0, end = limit - 1, status = 200;
      if (!text && request.headers.range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range);
        if (!match || (!match[1] && !match[2])) { response.writeHead(416, {'Content-Range':`bytes */${info.size}`}); response.end(); return; }
        start = match[1] ? Number(match[1]) : Math.max(0, info.size - Number(match[2]));
        end = match[1] && match[2] ? Math.min(Number(match[2]), info.size - 1) : info.size - 1;
        if (start > end || start >= info.size) { response.writeHead(416, {'Content-Range':`bytes */${info.size}`}); response.end(); return; }
        status = 206; response.setHeader('Content-Range', `bytes ${start}-${end}/${info.size}`);
      }
      response.setHeader('Content-Type', text ? 'text/plain; charset=utf-8' : row.mimeType);
      response.setHeader('Content-Disposition', `${url.searchParams.has('download') ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(row.filename)}`);
      response.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Cache-Control', 'private, no-cache'); response.setHeader('Accept-Ranges', 'bytes');
      response.setHeader('Content-Length', Math.max(0, end - start + 1)); response.writeHead(status);
      if (request.method === 'HEAD' || end < start) response.end();
      else await pipeline(file.createReadStream({ start, end, autoClose:false }), response);
    } finally { await file.close(); }
  }
  async upload(request, user, name) {
    if (!safeName(name)) throw problem(400, 'Choose a valid filename.');
    const { guard } = await this.profiles.initialize(user), target = join('uploads', randomUUID(), name);
    const path = await guard.path(target, true);
    // Uploads are intentional imports. Reading or previewing a file never writes it.
    await mkdir(dirname(path), { recursive:true, mode:0o700 });
    const temporary = join(dirname(path),'.upload');
    const file = await open(temporary, 'wx', 0o600); let size = 0;
    try {
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 1024 * 1024 * 1024) throw problem(413, 'Files must be smaller than 1 GiB.');
        await file.writeFile(chunk);
      }
      await file.sync();
    } catch (e) { await file.close(); await unlink(temporary); throw e; }
    finally { await file.close(); }
    await rename(temporary,path);
    return this.detail(user, idFor(target));
  }
  async handle(request, response, url, user, readBody) {
    const path = url.pathname, method = request.method;
    const expected = request.headers['x-clara-user'] || url.searchParams.get('profile');
    if (expected && expected !== user.id) { response.setHeader('X-Clara-Profile-Changed','1'); throw problem(409,'Your account changed. Reload this page.'); }
    if (path === '/api/media' && method === 'GET') {
      await this.profiles.initialize(user);
      let { rows, warnings } = await this.records(user);
      const search = (url.searchParams.get('search') ?? '').toLowerCase(), type = url.searchParams.get('kind'), source = url.searchParams.get('source');
      rows = rows.filter(r => (!type || type === 'all' || r.kind === type) && (!source || source === 'all' || r.source === source) && (!search || [r.filename,r.description,...r.people,...r.tags].join(' ').toLowerCase().includes(search)));
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      // The page size travels with the payload, so the endless feed cannot drift from the server.
      json(response, 200, { items:rows.slice(offset,offset+PER_PAGE).map(summary), total:rows.length, sizeBytes:rows.reduce((n,r) => n + r.sizeBytes,0), warnings, limit:PER_PAGE }); return true;
    }
    if (path === '/api/media/upload' && method === 'POST') { json(response,201,await this.upload(request,user,url.searchParams.get('name'))); return true; }
    const generator = path.match(/^\/api\/media\/generator\/(capabilities|catalog\/characters|jobs(?:\/[a-zA-Z0-9_-]+(?:\/(?:cancel|variation))?)?)$/);
    if (generator) {
      const target = generator[1];
      const allowed = target === 'jobs' ? ['GET','POST'] : /^jobs\//.test(target) && /\/(cancel|variation)$/.test(target) ? ['POST'] : ['GET'];
      if (!allowed.includes(method)) throw problem(405,'Method not allowed.');
      let input;
      if (method === 'POST') {
        input = await readBody(request);
        // Ownership and output directory always come from the server-issued token.
        if (input.outputDir !== undefined || input.owner !== undefined) throw problem(400,'Output location is managed by your profile.');
      }
      const value = await this.service(user,target + (method === 'GET' && target === 'jobs' ? '?archived=all&limit=200' : ''), {method,...(input ? {body:JSON.stringify(input)} : {})});
      json(response, method === 'POST' ? 202 : 200, value); return true;
    }
    const match = path.match(/^\/api\/media\/([A-Za-z0-9_-]+)(?:\/(file|regenerate|reference))?$/);
    if (!match) return false;
    const [,id,action] = match;
    if (action === 'file' && ['GET','HEAD'].includes(method)) { await this.serve(request,response,user,id,url); return true; }
    if (['regenerate','reference'].includes(action) && method === 'POST') {
      const {row} = await this.record(user,id);
      if (action === 'regenerate') {
        if (!row.jobId) throw problem(400,'This file has no saved Workbench generation to repeat.');
        const input = await readBody(request);
        json(response,202,await this.service(user,'jobs/'+row.jobId+'/variation',{method:'POST',body:JSON.stringify({requestId:input.requestId})}));
      } else if (row.jobId) json(response,201,await this.service(user,'jobs/'+row.jobId+'/reference',{method:'POST',body:'{}'}));
      else {
        if (row.kind !== 'image') throw problem(400,'Choose an image reference.');
        const {files} = await this.record(user,id), file = await open(await files.path(row.disk),constants.O_RDONLY | constants.O_NOFOLLOW);
        try { json(response,201,await this.service(user,'assets?name='+encodeURIComponent(row.filename),{method:'POST',headers:{'Content-Type':row.mimeType},body:file.createReadStream(),duplex:'half'})); }
        finally { await file.close(); }
      }
      return true;
    }
    if (!action) {
      if (method === 'GET') json(response,200,await this.detail(user,id));
      else if (method === 'PATCH') json(response,200,await this.update(user,id,await readBody(request)));
      else if (method === 'DELETE') { await this.remove(user,id); json(response,200,{removed:true}); }
      else throw problem(405,'Method not allowed.');
      return true;
    }
    throw problem(405,'Method not allowed.');
  }
}
