import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { Accounts } from '../src/accounts.js';

async function store(t) {
  const root = await mkdtemp(join(tmpdir(), 'clara-accounts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const accounts = new Accounts(root);
  await accounts.initialize();
  return { accounts, root };
}

test('first administrator is created once, and later creation requires a live administrator session', async t => {
  const { accounts } = await store(t);
  const attempts = await Promise.allSettled(['first', 'second'].map(id => accounts.create({ id, password: 'a private password' })));
  assert.equal(attempts.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal((await accounts.status('')).setupRequired, false);
  const initial = attempts.find(item => item.status === 'fulfilled').value;
  const identity = await accounts.authenticate(initial.token);
  await accounts.create({ id: 'member', password: 'another password' }, identity);
  const member = await accounts.login({ id: 'member', password: 'another password' });
  await assert.rejects(accounts.create({ id: 'intruder', password: 'password' }, await accounts.authenticate(member.token)), { status: 403 });
  assert.equal((await accounts.list(identity)).length, 2);
});

test('sessions survive recreation and elapsed years, and logout revokes only its device', async t => {
  const { accounts, root } = await store(t);
  const first = await accounts.create({ id: 'owner', password: 'a private password' });
  const second = await accounts.login({ id: 'owner', password: 'a private password' });
  const restarted = new Accounts(root, { clock: () => Date.now() + 10 * 365 * 86400_000 });
  await restarted.initialize();
  assert.equal((await restarted.authenticate(first.token)).user.id, 'owner');
  await restarted.logout(await restarted.authenticate(first.token));
  assert.equal(await accounts.authenticate(first.token), undefined);
  assert.equal((await accounts.authenticate(second.token)).user.id, 'owner');
  const raw = await import('node:fs/promises').then(fs => fs.readFile(accounts.path, 'utf8'));
  assert.equal(raw.includes(first.token), false);
  assert.equal(raw.includes('a private password'), false);
});

test('missing or malformed account state cannot reopen setup or replace credentials', async t => {
  const { accounts, root } = await store(t);
  await accounts.create({ id: 'owner', password: 'a private password' });
  await writeFile(accounts.path, '{broken');
  await assert.rejects(accounts.status(''), { status: 503 });
  await assert.rejects(accounts.create({ id: 'replacement', password: 'password' }), { status: 503 });
  await unlink(accounts.path);
  await assert.rejects(new Accounts(root).initialize(), { status: 503 });
});

test('Android Keystore proof restores a session after restart, consumes handoffs and respects revocation', async t => {
  const { accounts, root } = await store(t);
  const initial = await accounts.create({ id: 'owner', password: 'a private password' });
  const browser = await accounts.authenticate(initial.token);
  const pairing = await accounts.pair(browser);
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const encoded = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  async function connect(owner, pairingToken) {
    const challenge = await owner.challenge({ publicKey: encoded, pairingToken, label: 'Controlled Android device' });
    return owner.prove({ id: challenge.id, signature: sign('sha256', Buffer.from(challenge.message), privateKey).toString('base64') });
  }
  const first = await connect(accounts, pairing.token);
  const deviceToken = await accounts.redeem(first.handoff);
  await assert.rejects(accounts.redeem(first.handoff), { status: 401 });
  const restarted = new Accounts(root); await restarted.initialize();
  const restored = await connect(restarted);
  const freshToken = await restarted.redeem(restored.handoff);
  assert.equal((await restarted.authenticate(freshToken)).user.id, 'owner');
  await restarted.logout(await restarted.authenticate(freshToken));
  assert.equal(await restarted.authenticate(deviceToken), undefined);
  await assert.rejects(connect(restarted), { status: 401 });
  assert.equal((await restarted.authenticate(initial.token)).user.id, 'owner');
});
