import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes, createHash, scrypt as derive, timingSafeEqual, createPublicKey, verify } from 'node:crypto';
import { promisify } from 'node:util';
import { publishJSON, serial } from './storage.js';

const scrypt = promisify(derive);
const opaque = () => randomBytes(32).toString('base64url');
export const digest = value => createHash('sha256').update(value).digest('hex');
export const COOKIE = 'clara_session';
const COOKIE_SECONDS = 400 * 24 * 60 * 60;
export const problem = (status, message) => Object.assign(new Error(message), { status });
const record = value => value && typeof value === 'object' && !Array.isArray(value);
export function userID(value) {
  const id = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) throw problem(400, 'Use a username containing letters, numbers, underscores or hyphens.');
  return id;
}
export function cookieToken(request) {
  const matches = String(request.headers.cookie || '').split(';').map(part => part.trim()).filter(part => part.startsWith(COOKIE + '='));
  return matches.length === 1 ? matches[0].slice(COOKIE.length + 1) : '';
}
export function sessionCookie(request, token) {
  // HTTP remains supported for the existing LAN deployment. TLS connections use Secure.
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${token ? COOKIE_SECONDS : 0}${request.socket.encrypted || request.claraSecure ? '; Secure' : ''}`;
}
export function publicUser(user) { return { id: user.id, label: user.label, admin: user.admin, disabled: user.disabled }; }
async function passwordHash(password, salt = randomBytes(16).toString('hex')) {
  if (typeof password !== 'string' || !password.length) throw problem(400, 'A password is required.');
  const hash = await scrypt(password, salt, 64);
  return { salt, hash: hash.toString('hex') };
}

export class Accounts {
  run = serial();
  challenges = new Map();
  pairings = new Map();
  handoffs = new Map();
  attempts = new Map();
  constructor(dataRoot, { clock = Date.now } = {}) {
    this.directory = join(dataRoot, 'shared', 'pi-auth');
    this.path = join(this.directory, 'accounts.json');
    this.clock = clock;
  }
  async initialize() {
    await mkdir(join(this.directory, '..'), { recursive: true, mode: 0o700 });
    let fresh = false;
    try { await mkdir(this.directory, { mode: 0o700 }); fresh = true; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (fresh) await publishJSON(this.path, { revision: 0, users: {}, sessions: {}, devices: {} });
    // The directory itself guards initialization: an existing, missing record is never a fresh installation.
    await this.read();
  }
  async read() {
    try {
      const value = JSON.parse(await readFile(this.path, 'utf8'));
      if (!record(value) || !Number.isSafeInteger(value.revision) || !record(value.users) || !record(value.sessions) || !record(value.devices)) throw new Error('Invalid account record');
      for (const [id, user] of Object.entries(value.users)) {
        if (!record(user) || user.id !== id || userID(id) !== id || typeof user.admin !== 'boolean' || typeof user.disabled !== 'boolean' || !/^[a-f0-9]{32}$/.test(user.password?.salt || '') || !/^[a-f0-9]{128}$/.test(user.password?.hash || '')) throw new Error('Invalid user record');
      }
      if (Object.keys(value.users).length && !Object.values(value.users).some(user => user.admin && !user.disabled)) throw new Error('No active administrator');
      for (const [key, session] of Object.entries(value.sessions)) if (!/^[a-f0-9]{64}$/.test(key) || !record(session) || !value.users[session.user]) throw new Error('Invalid session record');
      for (const [id, device] of Object.entries(value.devices)) if (!record(device) || device.id !== id || !value.users[device.user] || typeof device.publicKey !== 'string') throw new Error('Invalid device record');
      return value;
    } catch (error) { throw problem(503, 'Clara account storage is unavailable. Existing accounts have been preserved; restore the account record to continue.'); }
  }
  async change(operation) {
    return this.run(async () => {
      const state = await this.read();
      const result = await operation(state);
      state.revision++;
      await publishJSON(this.path, state);
      return result;
    });
  }
  async authenticate(token) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    const state = await this.read(), key = digest(token), session = state.sessions[key];
    if (!session || state.users[session.user]?.disabled) return undefined;
    if (session.device && (!state.devices[session.device] || state.devices[session.device].revoked)) return undefined;
    return { user: publicUser(state.users[session.user]), session: key };
  }
  async status(token) {
    const state = await this.read();
    const identity = await this.authenticate(token);
    return { setupRequired: !Object.keys(state.users).length, user: identity?.user ?? null };
  }
  issue(state, user, device) {
    const token = opaque();
    state.sessions[digest(token)] = { user, createdAt: this.clock(), ...(device ? { device } : {}) };
    return token;
  }
  async create(input, identity) {
    const id = userID(input.id), password = await passwordHash(input.password);
    return this.change(state => {
      const first = !Object.keys(state.users).length;
      if (!first && (!identity || !state.users[identity.user.id]?.admin || state.users[identity.user.id]?.disabled || !state.sessions[identity.session])) throw problem(403, 'Only an administrator can create accounts.');
      if (first && identity) throw problem(409, 'Reload initial setup.');
      if (Object.hasOwn(state.users, id)) throw problem(409, 'That username already exists.');
      const user = { id, label: String(input.label || id).trim(), admin: first || input.admin === true, disabled: false, password };
      Object.defineProperty(state.users, id, { enumerable: true, writable: true, configurable: true, value: user });
      return { user: publicUser(user), ...(first ? { token: this.issue(state, id) } : {}) };
    });
  }
  async login(input, address = '') {
    const id = userID(input.id), key = `${address}:${id}`, now = this.clock();
    const attempts = (this.attempts.get(key) || []).filter(time => now - time < 60_000);
    if (attempts.length >= 10) throw problem(429, 'Too many login attempts. Wait a minute and try again.');
    attempts.push(now); this.attempts.set(key, attempts);
    const state = await this.read(), user = Object.hasOwn(state.users, id) && state.users[id];
    const expected = user?.password ?? { salt: '0'.repeat(32), hash: '0'.repeat(128) };
    const candidate = await passwordHash(input.password, expected.salt);
    if (!user || user.disabled || !timingSafeEqual(Buffer.from(candidate.hash, 'hex'), Buffer.from(expected.hash, 'hex'))) throw problem(401, 'Incorrect username or password.');
    this.attempts.delete(key);
    return this.change(current => {
      const active = current.users[id];
      if (!active || active.disabled || active.password.hash !== expected.hash) throw problem(401, 'The account changed. Sign in again.');
      return { user: publicUser(active), token: this.issue(current, id) };
    });
  }
  async logout(identity) {
    if (!identity) return;
    await this.change(state => {
      const session = state.sessions[identity.session];
      if (session?.device && state.devices[session.device]) {
        state.devices[session.device].revoked = true;
        for (const [key, item] of Object.entries(state.sessions)) if (item.device === session.device) delete state.sessions[key];
      }
      delete state.sessions[identity.session];
    });
  }
  async list(identity) {
    const state = await this.read();
    this.requireAdmin(state, identity);
    return Object.values(state.users).map(publicUser);
  }
  requireAdmin(state, identity) {
    const user = identity && state.users[identity.user.id];
    if (!user?.admin || user.disabled || !state.sessions[identity.session]) throw problem(403, 'Administrator access is required.');
  }
  async update(identity, id, input) {
    id = userID(id);
    const password = input.password !== undefined ? await passwordHash(input.password) : undefined;
    return this.change(state => {
      this.requireAdmin(state, identity);
      const user = Object.hasOwn(state.users, id) && state.users[id];
      if (!user) throw problem(404, 'Unknown account.');
      if (typeof input.label === 'string') user.label = input.label.trim() || id;
      if (typeof input.disabled === 'boolean') user.disabled = input.disabled;
      const roleChanged = typeof input.admin === 'boolean' && input.admin !== user.admin;
      if (typeof input.admin === 'boolean') user.admin = input.admin;
      if (!Object.values(state.users).some(item => item.admin && !item.disabled)) throw problem(409, 'Keep at least one enabled administrator.');
      if (password) user.password = password;
      if (user.disabled || input.revoke === true || password || roleChanged) {
        for (const [key, session] of Object.entries(state.sessions)) if (session.user === id) delete state.sessions[key];
        for (const device of Object.values(state.devices)) if (device.user === id) device.revoked = true;
      }
      return publicUser(user);
    });
  }
  prune(map) { for (const [key, value] of map) if (value.expiresAt <= this.clock()) map.delete(key); }
  async pair(identity) {
    if (!await this.authenticateSession(identity)) throw problem(401, 'Sign in before pairing a device.');
    this.prune(this.pairings);
    const token = opaque(), expiresAt = this.clock() + 5 * 60_000;
    this.pairings.set(digest(token), { user: identity.user.id, session: identity.session, expiresAt });
    return { token, expiresAt };
  }
  async authenticateSession(identity) {
    if (!identity) return false;
    const state = await this.read();
    return state.sessions[identity.session]?.user === identity.user.id && !state.users[identity.user.id]?.disabled;
  }
  async challenge(input) {
    let key;
    try { key = createPublicKey({ key: Buffer.from(input.publicKey, 'base64'), format: 'der', type: 'spki' }); }
    catch { throw problem(400, 'Invalid device public key.'); }
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails.namedCurve !== 'prime256v1') throw problem(400, 'Use a P-256 device key.');
    const publicKey = key.export({ format: 'der', type: 'spki' }).toString('base64'), device = digest(publicKey);
    const state = await this.read();
    this.prune(this.pairings); this.prune(this.challenges);
    const pairingKey = input.pairingToken ? digest(input.pairingToken) : undefined;
    const pairing = pairingKey && this.pairings.get(pairingKey);
    const saved = state.devices[device];
    const user = pairing?.user ?? (!saved?.revoked && saved?.user);
    if (!user || state.users[user]?.disabled || (pairing && state.sessions[pairing.session]?.user !== user)) throw problem(401, 'This device must pair again.');
    if (saved && saved.user !== user) throw problem(409, 'Unpair this device before choosing another account.');
    const id = opaque(), message = `clara-web-auth-v1\n${opaque()}`, expiresAt = this.clock() + 60_000;
    this.challenges.set(id, { publicKey, device, user, pairingKey, label: String(input.label || 'Android'), message, expiresAt });
    return { id, message, expiresAt };
  }
  async prove(input) {
    this.prune(this.challenges);
    const challenge = this.challenges.get(input.id); this.challenges.delete(input.id);
    let valid = false;
    try { valid = challenge && verify('sha256', Buffer.from(challenge.message), createPublicKey({ key: Buffer.from(challenge.publicKey, 'base64'), format: 'der', type: 'spki' }), Buffer.from(input.signature, 'base64')); } catch { /* Unusable proof is consumed. */ }
    if (!valid) throw problem(401, 'Device authentication failed.');
    await this.change(state => {
      const pairing = challenge.pairingKey && this.pairings.get(challenge.pairingKey);
      if (challenge.pairingKey) {
        if (!pairing || pairing.expiresAt <= this.clock() || state.sessions[pairing.session]?.user !== challenge.user) throw problem(401, 'Pairing expired.');
      } else if (!state.devices[challenge.device] || state.devices[challenge.device].revoked) throw problem(401, 'This device must pair again.');
      if (!state.users[challenge.user] || state.users[challenge.user].disabled) throw problem(401, 'Account access has been revoked.');
      state.devices[challenge.device] = { id: challenge.device, user: challenge.user, publicKey: challenge.publicKey, label: challenge.label, revoked: false };
    });
    if (challenge.pairingKey) this.pairings.delete(challenge.pairingKey);
    this.prune(this.handoffs);
    const handoff = opaque(), expiresAt = this.clock() + 60_000;
    this.handoffs.set(digest(handoff), { user: challenge.user, device: challenge.device, expiresAt });
    return { handoff, expiresAt };
  }
  async redeem(token) {
    this.prune(this.handoffs);
    const key = digest(String(token)), handoff = this.handoffs.get(key); this.handoffs.delete(key);
    if (!handoff) throw problem(401, 'Browser handoff expired. Reconnect the device.');
    return this.change(state => {
      if (!state.devices[handoff.device] || state.devices[handoff.device].revoked || state.users[handoff.user]?.disabled) throw problem(401, 'Device access has been revoked.');
      return this.issue(state, handoff.user, handoff.device);
    });
  }
}
