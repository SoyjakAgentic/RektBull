/**
 * Hyperliquid agent keys kept sealed by the signing service (envelope storage, the default: signer/keystore.js, with
 * hyperliquid/agentKeys.js and the daily check in hyperliquid/agentKeyAudit.js), against Postgres (TEST_DATABASE_URL)
 * and a stand-in KMS whose wrap key really seals (AES-GCM bound to the data it's given):
 *   - the signing service makes the key and keeps only its sealed copy; the trade service learns only the address;
 *   - a sealed key opens only on its own row, intact, under an HSM wrap key the signing service may use;
 *   - keys are shredded when they end, and a shredded id is never made again;
 *   - HL_AGENT_KEY_STORAGE picks where new keys go, and a key keeps its storage;
 *   - the daily check counts the wrap key's Decrypts against the signatures logged (Hyperliquid's, GMX's and Aster's
 *     sealed keys alike), and alerts on more Decrypts than
 *     signatures and on a day with signatures but no Decrypts in the log.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const { fakeKms, agentKeyFor, RING, WRAP_KEY } = require('./helpers/fakeKms');

const DB = process.env.TEST_DATABASE_URL;
const OWNER = ethers.Wallet.createRandom().address.toLowerCase();
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', PUBLIC_URL: 'https://rektbull.test', DATABASE_URL: DB || '',
  HL_ENABLED: 'true', HL_NETWORK: 'testnet', HL_AUTO_ENABLED: 'true', KMS_AGENT_WRAP_KEY: WRAP_KEY, ADMIN_WALLETS: OWNER,
  HL_AGENT_KEYS_PER_ACCOUNT_DAY: '5',
});
const env = require('../src/config/env');
const agentKeys = require('../src/hyperliquid/agentKeys');
const keystore = require('../src/signer/keystore');
const audit = require('../src/hyperliquid/agentKeyAudit');
test.after(() => audit.end()); // the check's own database pool
const hlSigner = require('./helpers/hlSigner');

const DAY = 86400000;
const skip = !DB && 'set TEST_DATABASE_URL to run';

async function setup(t, kmsOpts) {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const kms = fakeKms(kmsOpts);
  agentKeys.setClientForTests(kms);
  t.after(() => agentKeys.setClientForTests(null));
  const ledger = await hlSigner.freshLedger(t);
  return { db, kms, ledger };
}

async function account(db) {
  const { rows: [a] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [ethers.Wallet.createRandom().address.toLowerCase()]);
  return a;
}

const sealedRow = async (s, address) => (await s.ledger.query('SELECT * FROM signer.agent_keys WHERE address = $1', [address])).rows[0];
const keyRow = async (s, address) => (await s.db.query('SELECT * FROM hl_agent_keys WHERE address = $1', [address])).rows[0];
const refused = code => err => { assert.equal(err.code, code, err.message); return true; };
const ledger = require('../src/signer/ledger');
const openKey = row => ledger.tx(c => keystore.open(row, c)); // opened for one signature, as policy.sign does
/** Changes env for one test. */
const withEnv = (t, values) => { const saved = Object.fromEntries(Object.keys(values).map(k => [k, env[k]])); Object.assign(env, values); t.after(() => Object.assign(env, saved)); };

test('the signing service makes the key and keeps only its sealed copy; the trade service learns only the address', { skip }, async t => {
  const s = await setup(t);
  const a = await account(s.db);
  const asked = await agentKeys.prepare(a, { fundsUsd: 1000 });
  assert.equal(asked.status, 'requested');
  assert.match(asked.note, /signing service/);
  assert.equal(s.kms.wrap.encrypts, 0, 'the API only asks');
  const agent = await agentKeyFor(a);
  const k = await keyRow(s, agent);
  assert.equal(k.storage, 'envelope');
  assert.equal(k.key_version, null, 'no KMS key of its own');
  assert.equal(s.kms.calls.filter(c => c[0] === 'createCryptoKey').length, 0);
  assert.equal(s.kms.wrap.encrypts, 1);

  const r = await sealedRow(s, agent);
  assert.equal(r.key_id, k.key_id);
  assert.equal(r.account_id, String(a.id));
  assert.equal(r.wrap_key_version, `${WRAP_KEY}/cryptoKeyVersions/1`);
  assert.ok(Buffer.isBuffer(r.sealed) && r.sealed.length > 32);
  // It opens to the key of that address, with one Decrypt.
  const w = await openKey(r);
  assert.equal(w.address.toLowerCase(), agent);
  assert.equal(s.kms.wrap.decrypts, 1);
  // The sealed copy isn't the key.
  assert.ok(!r.sealed.includes(Buffer.from(w.privateKey.slice(2), 'hex')));

  // Asked again (an answer lost): the same key, not sealed again, and never the sealed copy in the answer.
  const again = await keystore.make({ venue: 'hyperliquid', key_id: k.key_id, account_id: String(a.id) });
  assert.deepEqual(again, { key_id: k.key_id, venue: 'hyperliquid', address: agent, shredded: false });
  assert.equal(s.kms.wrap.encrypts, 1);
  // Another account's id: refused.
  const b = await account(s.db);
  await assert.rejects(keystore.make({ venue: 'hyperliquid', key_id: k.key_id, account_id: String(b.id) }), refused('wrong_agent'));
  await assert.rejects(keystore.make({ venue: 'hyperliquid', key_id: 'hl-agent-xyz', account_id: String(a.id) }), refused('bad_request'));
  await assert.rejects(keystore.make({ venue: 'aster', key_id: k.key_id, account_id: String(a.id) }), refused('bad_request'));
  // live(): the row, only for the address it was made for.
  assert.equal((await keystore.live(k.key_id, agent)).address, agent);
  await assert.rejects(keystore.live(k.key_id, ethers.Wallet.createRandom().address.toLowerCase()), refused('agent_key_mismatch'));
});

test('a sealed key opens only on its own row, intact, under an HSM wrap key the signing service may use', { skip }, async t => {
  const s = await setup(t);
  const a = await account(s.db);
  const b = await account(s.db);
  const ra = await sealedRow(s, await agentKeyFor(a));
  const rb = await sealedRow(s, await agentKeyFor(b));

  // B's sealed key moved onto A's row: it doesn't open (it's bound to B's id and address).
  await s.ledger.query('UPDATE signer.agent_keys SET sealed = $2 WHERE key_id = $1', [ra.key_id, rb.sealed]);
  await assert.rejects(openKey(ra), refused('agent_key_unavailable'));
  await s.ledger.query('UPDATE signer.agent_keys SET sealed = $2 WHERE key_id = $1', [ra.key_id, ra.sealed]);
  // Asked for under another grant's address: not opened at all.
  await assert.rejects(openKey({ ...rb, address: ra.address }), refused('agent_key_mismatch'));
  assert.equal(s.kms.wrap.decrypts, 0);

  // The wrap key disabled (every key stopped at once), or the signing service's role removed: nothing opens.
  s.kms.wrap.state = 'DISABLED';
  await assert.rejects(openKey(ra), refused('agent_key_unavailable'));
  s.kms.wrap.state = 'ENABLED';
  s.kms.wrap.denied = true;
  await assert.rejects(openKey(ra), refused('agent_key_unavailable'));
  s.kms.wrap.denied = false;
  assert.equal((await openKey(ra)).address.toLowerCase(), ra.address);

  // A wrap key that isn't HSM: no key is kept.
  const soft = await setup(t, { wrapProtection: 'SOFTWARE' });
  const cc = await account(soft.db);
  await agentKeys.prepare(cc, { fundsUsd: 1000 });
  await agentKeys.provision();
  const { rows: [pending] } = await soft.db.query('SELECT * FROM hl_agent_keys WHERE account_id = $1', [cc.id]);
  assert.equal(pending.status, 'requested');
  assert.match(pending.error, /not HSM/);
  assert.equal((await soft.ledger.query('SELECT count(*)::int AS n FROM signer.agent_keys')).rows[0].n, 0);
});

test('KMS\'s answers are checked end to end (CRC32C)', { skip }, async t => {
  // A sealing KMS didn't confirm it received intact: nothing is kept.
  let s = await setup(t, { tamper: { encrypt: r => ({ ...r, verifiedPlaintextCrc32c: false }) } });
  let a = await account(s.db);
  await assert.rejects(keystore.make({ venue: 'hyperliquid', key_id: `hl-agent-${'1'.repeat(32)}`, account_id: String(a.id) }), /intact/);
  s = await setup(t, { tamper: { encrypt: r => ({ ...r, ciphertext: Buffer.concat([r.ciphertext, Buffer.from([0])]) }) } });
  a = await account(s.db);
  await assert.rejects(keystore.make({ venue: 'hyperliquid', key_id: `hl-agent-${'2'.repeat(32)}`, account_id: String(a.id) }), /ciphertextCrc32c/);
  assert.equal((await s.ledger.query('SELECT count(*)::int AS n FROM signer.agent_keys')).rows[0].n, 0);
  // An opened key whose checksum doesn't match: not used.
  s = await setup(t, { tamper: { decrypt: r => ({ ...r, plaintextCrc32c: { value: 1 } }) } });
  a = await account(s.db);
  const r = await sealedRow(s, await agentKeyFor(a));
  await assert.rejects(openKey(r), refused('agent_key_unavailable'));
});

test('keys are shredded when they end, and a shredded id is never made again', { skip }, async t => {
  const s = await setup(t);
  const a = await account(s.db);
  const agent = await agentKeyFor(a);
  const k = await keyRow(s, agent);
  // Left unapproved for 24 hours: shredded on the next pass.
  await s.db.query(`UPDATE hl_agent_keys SET created_at = now() - interval '25 hours' WHERE id = $1`, [k.id]);
  await agentKeys.retire();
  const after = await keyRow(s, agent);
  assert.equal(after.status, 'unused');
  assert.ok(after.disabled_at);
  assert.ok(await s.kms.ended(agent));
  const r = await sealedRow(s, agent);
  assert.equal(r.sealed, null);
  assert.equal(r.shred_reason, 'unused');
  await assert.rejects(keystore.live(k.key_id, agent), refused('agent_key_disabled'));
  await assert.rejects(keystore.make({ venue: 'hyperliquid', key_id: k.key_id, account_id: String(a.id) }), refused('agent_key_disabled'));
  // Shredding again is fine; another account can't.
  assert.equal((await keystore.shred({ venue: 'hyperliquid', key_id: k.key_id, account_id: String(a.id) })).shredded, true);
  const b = await account(s.db);
  await assert.rejects(keystore.shred({ venue: 'hyperliquid', key_id: k.key_id, account_id: String(b.id) }), refused('wrong_agent'));

  // An id shredded before it was made (its request ended while the make was on its way): the make finds it shredded,
  // and the trade service gives up on it at once.
  const id = `hl-agent-${'a'.repeat(32)}`;
  await keystore.shred({ venue: 'hyperliquid', key_id: id, account_id: String(b.id) });
  await s.db.query(`INSERT INTO hl_agent_keys (id, account_id, key_id, storage) VALUES (gen_random_uuid(), $1, $2, 'envelope')`, [b.id, id]);
  await agentKeys.provision();
  const { rows: [late] } = await s.db.query('SELECT status, error FROM hl_agent_keys WHERE key_id = $1', [id]);
  assert.equal(late.status, 'failed');
  assert.match(late.error, /shredded/);
  assert.equal(s.kms.wrap.encrypts, 1, 'never sealed');
});

test('the owner\'s script shreds one account\'s key at once', { skip }, async t => {
  const s = await setup(t);
  const a = await account(s.db);
  const agent = await agentKeyFor(a);
  const lines = [];
  const script = require('../scripts/hl-agent-keys');
  const dbs = { url: DB, signerUrl: DB };
  await script.shred(agent, undefined, { ...dbs, log: l => lines.push(l) });
  assert.match(lines.pop(), /would shred/);
  assert.ok((await sealedRow(s, agent)).sealed, 'not without --yes');
  assert.equal((await keyRow(s, agent)).status, 'ready', 'nor recorded');
  await script.shred(agent, '--yes', { ...dbs, log: l => lines.push(l) });
  assert.match(lines.pop(), /Shredded/);
  assert.ok(await s.kms.ended(agent));
  await assert.rejects(keystore.live((await keyRow(s, agent)).key_id, agent), refused('agent_key_disabled'));
  // Recorded in the trade service's ledger too, so a restore of the signing service's database alone doesn't undo it:
  // the key (offered, not yet approved) ended there as unused, so it can't be approved, and `reshred` finds it.
  assert.equal((await keyRow(s, agent)).status, 'unused');
  await s.ledger.query(`UPDATE signer.agent_keys SET sealed = '\\x00', shredded_at = NULL, shred_reason = NULL WHERE address = $1`, [agent]); // a restore to before the shred
  assert.deepEqual((await script.reshred('--yes', { ...dbs, log: () => {} })).back.map(k => k.address), [agent]);
  assert.equal((await sealedRow(s, agent)).sealed, null);
  await assert.rejects(script.shred('0x12', '--yes', dbs), /address/);
  await assert.rejects(script.shred(agent, '--yes', { url: '', signerUrl: DB }), /DATABASE_URL/);
  await assert.rejects(script.shred(ethers.Wallet.createRandom().address, '--yes', { ...dbs, log: () => {} }), /no sealed key/);
});

test('the owner\'s stop of a granted key revokes its grant and cancels what it queued', { skip }, async t => {
  const s = await setup(t);
  const a = await account(s.db);
  const agent = await agentKeyFor(a);
  const { rows: [g] } = await s.db.query(
    `INSERT INTO hl_auto_grants (id, account_id, wallet, agent_address, valid_until, max_trade_usd, max_day_usd, max_leverage, agent_key_id)
     SELECT gen_random_uuid(), $1, $3, $2, now() + interval '7 days', 100, 500, 3, id FROM hl_agent_keys WHERE address = $2 RETURNING id`, [a.id, agent, a.wallet]);
  await s.db.query(`UPDATE hl_agent_keys SET status = 'granted', grant_id = $1 WHERE address = $2`, [g.id, agent]);
  // A close asked for from a Telegram chat (linked to the account), still queued.
  await s.db.query(`INSERT INTO alert_channels (account_id, kind, target, verified_at) VALUES ($1, 'telegram', '4242', now())`, [a.id]);
  await s.db.query(`INSERT INTO hl_auto_intents (id, grant_id, account_id, coin, side, size_usd, leverage, source, status, notify_chat) VALUES (gen_random_uuid(), $1, $2, 'BTC', 'close', 50, 2, 'user', 'queued', 4242)`, [g.id, a.id]);
  await require('../scripts/hl-agent-keys').shred(agent, '--yes', { url: DB, signerUrl: DB, log: () => {} });
  assert.equal((await keyRow(s, agent)).status, 'ended');
  assert.equal((await s.db.query('SELECT status FROM hl_auto_grants WHERE id = $1', [g.id])).rows[0].status, 'revoked');
  assert.deepEqual((await s.db.query('SELECT status FROM hl_auto_intents WHERE grant_id = $1', [g.id])).rows.map(r => r.status), ['cancelled']);
  // The script can't reach Telegram; the trade service's job tells the chat, once.
  const bot = require('../src/providers/telegramBot');
  const send = bot.send;
  t.after(() => { bot.send = send; });
  const said = [];
  bot.send = async (chat, text) => { said.push({ chat, text }); return {}; };
  const auto = require('../src/hyperliquid/auto');
  await auto.notifyCancelled();
  await auto.notifyCancelled();
  assert.equal(said.length, 1);
  assert.equal(said[0].chat, '4242');
  assert.match(said[0].text, /^Not done: Close BTC\. Cancelled: RektBull stopped this grant's agent key\. Nothing was sent\./);
});

test('after a restore of the signing service\'s database, the owner\'s script shreds again the keys the trade service ended', { skip }, async t => {
  const s = await setup(t);
  const a = await account(s.db);
  const gone = await agentKeyFor(a); // ended, then brought back by the restore
  const live = await agentKeyFor(await account(s.db)); // still in use: left alone
  await s.db.query(`UPDATE hl_agent_keys SET status = 'ended', ended_at = now(), disabled_at = now() WHERE address = $1`, [gone]);
  assert.ok((await sealedRow(s, gone)).sealed, 'the restore brought its sealed copy back');
  const lines = [];
  const script = require('../scripts/hl-agent-keys');
  const seen = await script.reshred(undefined, { url: DB, signerUrl: DB, log: l => lines.push(l) });
  assert.deepEqual(seen.back.map(k => k.address), [gone]);
  assert.ok((await sealedRow(s, gone)).sealed, 'not without --yes');
  await script.reshred('--yes', { url: DB, signerUrl: DB, log: l => lines.push(l) });
  assert.equal((await sealedRow(s, gone)).sealed, null);
  await assert.rejects(keystore.live((await keyRow(s, gone)).key_id, gone), refused('agent_key_disabled'));
  assert.ok((await sealedRow(s, live)).sealed, 'a live key is left alone');
  assert.deepEqual(await script.reshred('--yes', { url: DB, signerUrl: DB, log: () => {} }), { back: [], lost: [], terms: [] }, 'nothing left to shred, nor terms to put back');
  // A key made after the point restored to is gone from the signing service: it's marked shredded, so its id is never
  // made again and its grant ends on its next signature (the disabled refusal), rather than failing as a mismatch.
  const lostKey = (await keyRow(s, live)).key_id;
  await s.ledger.query('DELETE FROM signer.agent_keys WHERE key_id = $1', [lostKey]);
  // A second one, asked for two days ago: its empty row is dated then, so it doesn't take today's allowance.
  const older = await agentKeyFor(await account(s.db));
  const olderKey = (await keyRow(s, older)).key_id;
  await s.ledger.query('DELETE FROM signer.agent_keys WHERE key_id = $1', [olderKey]);
  await s.db.query(`UPDATE hl_agent_keys SET created_at = now() - interval '2 days', ready_at = now() - interval '2 days', status = 'granted' WHERE key_id = $1`, [olderKey]);
  await assert.rejects(keystore.live(lostKey, live), refused('agent_key_mismatch'));
  assert.equal((await keyRow(s, live)).status, 'ready', 'offered, not yet approved');
  const r = await script.reshred('--yes', { url: DB, signerUrl: DB, log: () => {} });
  assert.deepEqual(r.lost.map(k => k.key_id).sort(), [lostKey, olderKey].sort());
  const dated = async id => (await s.ledger.query(`SELECT created_at > now() - interval '24 hours' AS today FROM signer.agent_keys WHERE key_id = $1`, [id])).rows[0].today;
  assert.equal(await dated(lostKey), true, 'made today: counts for today');
  assert.equal(await dated(olderKey), false, 'made two days ago: not');
  assert.equal((await s.db.query('SELECT status FROM hl_agent_keys WHERE key_id = $1', [olderKey])).rows[0].status, 'ended');
  await assert.rejects(keystore.live(lostKey, live), refused('agent_key_disabled'));
  // Ended in the trade service's ledger too: an offer no longer claimable, so no approval (nor its fee) for it.
  assert.equal((await keyRow(s, live)).status, 'unused');
  assert.equal(await agentKeys.claimable({ id: (await keyRow(s, live)).account_id }, live), false);
  await assert.rejects(keystore.make({ venue: 'hyperliquid', key_id: lostKey, account_id: String((await keyRow(s, live)).account_id) }), err => err.status === 409);
  await assert.rejects(script.reshred('--yes', { url: '', signerUrl: DB }), /DATABASE_URL/);
});

test('HL_AGENT_KEY_STORAGE picks where new keys go; a key keeps its storage', { skip }, async t => {
  const s = await setup(t);
  const a = await account(s.db);
  const sealed = await agentKeyFor(a);
  // The owner moves Hyperliquid onto HSM keys: new keys are made in KMS on the ring; the sealed one still opens.
  withEnv(t, { hlAgentKeyStorage: 'hsm', kmsHlAgentKeyRing: RING, kmsAgentWrapKey: env.kmsAgentWrapKey });
  const b = await account(s.db);
  const hsm = await agentKeyFor(b);
  const kb = await keyRow(s, hsm);
  assert.equal(kb.storage, 'hsm');
  assert.match(kb.key_version, /\/cryptoKeys\/hl-agent-[0-9a-f]{32}\/cryptoKeyVersions\/1$/);
  assert.equal(s.kms.calls.filter(c => c[0] === 'createCryptoKey').length, 1);
  assert.equal((await keyRow(s, sealed)).storage, 'envelope');
  assert.equal((await openKey(await sealedRow(s, sealed))).address.toLowerCase(), sealed);
  // Each is retired its own way.
  await s.db.query(`UPDATE hl_agent_keys SET created_at = now() - interval '25 hours'`);
  await agentKeys.retire();
  assert.ok(await s.kms.ended(sealed));
  assert.equal(s.kms.stateOf(hsm), 'DISABLED');

  // A storage that isn't one, or one not set up: no keys.
  const c = await account(s.db);
  env.hlAgentKeyStorage = null;
  await assert.rejects(agentKeys.prepare(c, { fundsUsd: 1000 }), err => err.code === 'no_agent_key' && /HL_AGENT_KEY_STORAGE/.test(err.message));
  Object.assign(env, { hlAgentKeyStorage: 'envelope', kmsAgentWrapKey: '' });
  await assert.rejects(agentKeys.prepare(c, { fundsUsd: 1000 }), err => err.code === 'no_agent_key' && /KMS_AGENT_WRAP_KEY/.test(err.message));
  await assert.rejects(keystore.make({ venue: 'hyperliquid', key_id: `hl-agent-${'b'.repeat(32)}`, account_id: String(c.id) }), refused('no_agent_key'));
  Object.assign(env, { hlAgentKeyStorage: 'hsm', kmsHlAgentKeyRing: '' });
  await assert.rejects(agentKeys.prepare(c, { fundsUsd: 1000 }), err => err.code === 'no_agent_key' && /KMS_HL_AGENT_KEY_RING/.test(err.message));
});

test('a shred waits for a signature already opening its key, and nothing opens after it', { skip }, async t => {
  const s = await setup(t);
  const a = await account(s.db);
  const agent = await agentKeyFor(a);
  const r = await sealedRow(s, agent);
  let shredded = false;
  let shred;
  await s.ledger.tx(async c => {
    assert.equal((await keystore.open(r, c)).address.toLowerCase(), agent);
    shred = keystore.shred({ venue: 'hyperliquid', key_id: r.key_id, account_id: String(a.id) }).then(x => { shredded = true; return x; });
    await new Promise(done => setTimeout(done, 300));
    assert.equal(shredded, false, 'the shred waits while the signature is being made');
  });
  assert.equal((await shred).shredded, true);
  await assert.rejects(openKey(r), refused('agent_key_disabled'));
  assert.equal(s.kms.wrap.decrypts, 1);
});

test('the signing service makes at most HL_AGENT_KEYS_MAX keys a day', { skip }, async t => {
  const s = await setup(t);
  withEnv(t, { hlAgentKeysMax: 3 });
  const a = await account(s.db);
  const make = n => keystore.make({ venue: 'hyperliquid', key_id: `hl-agent-${String(n).repeat(32)}`, account_id: String(a.id) });
  const shred = n => keystore.shred({ venue: 'hyperliquid', key_id: `hl-agent-${String(n).repeat(32)}`, account_id: String(a.id) });
  await shred(5); // shredded before it was made: an empty row, which counts too
  await make(1);
  await make(2);
  await assert.rejects(make(3), refused('keys_full'), 'the empty row counted');
  assert.equal((await make(1)).key_id, `hl-agent-${'1'.repeat(32)}`, 'one already made is still given back');
  await assert.rejects(shred(9), refused('keys_full'), 'nor an empty row for an id never made, past the limit');
  assert.equal((await s.ledger.query(`SELECT count(*)::int AS n FROM signer.agent_keys WHERE key_id = $1`, [`hl-agent-${'9'.repeat(32)}`])).rows[0].n, 0);
  assert.equal((await shred(1)).shredded, true, 'a key made is shredded whatever the count');
  assert.equal((await shred(5)).shredded, true, 'and an empty row again');
  await assert.rejects(make(3), refused('keys_full'), 'a key made and then shredded still counts for the day');
  // Asked for at the same moment: the count and the insert are one at a time, so only the limit's worth are made.
  withEnv(t, { hlAgentKeysMax: 5 });
  const results = await Promise.allSettled([6, 7, 8].map(make));
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 2);
  assert.ok(results.some(x => x.status === 'rejected' && x.reason.code === 'keys_full'));
});

test('retiring isn\'t held up by ids the signing service refuses while its day is full', { skip }, async t => {
  const s = await setup(t);
  withEnv(t, { hlAgentKeysMax: 100 });
  const a = await account(s.db);
  const agent = await agentKeyFor(a);
  // A key the signing service made whose answer was lost: no address in the trade service's ledger.
  const lostId = `hl-agent-${'e'.repeat(32)}`;
  await keystore.make({ venue: 'hyperliquid', key_id: lostId, account_id: String(a.id) });
  await s.db.query(`INSERT INTO hl_agent_keys (id, account_id, key_id, storage, status, ended_at) VALUES (gen_random_uuid(), $1, $2, 'envelope', 'unused', now())`, [a.id, lostId]);
  // Ahead of both by when they ended: 25 ids never made, each refused (keys_full) once the day is full.
  for (let i = 0; i < 25; i++) {
    await s.db.query(`INSERT INTO hl_agent_keys (id, account_id, key_id, storage, status, ended_at) VALUES (gen_random_uuid(), $1, $2, 'envelope', 'unused', now() - interval '1 hour')`,
      [a.id, `hl-agent-${String(i).padStart(32, 'f')}`]);
  }
  withEnv(t, { hlAgentKeysMax: 2 });
  await s.db.query(`UPDATE hl_agent_keys SET created_at = now() - interval '25 hours' WHERE address = $1`, [agent]);
  await agentKeys.retire();
  assert.ok((await keyRow(s, agent)).disabled_at, 'a key made goes first');
  assert.equal((await sealedRow(s, agent)).sealed, null);
  const refusedRows = (await s.db.query(`SELECT count(*)::int AS n FROM hl_agent_keys WHERE retire_tried_at IS NOT NULL AND disabled_at IS NULL`)).rows[0].n;
  assert.equal(refusedRows, 19, 'the rest of the batch: refused, and tried later');
  // The next pass takes the ones not tried yet first, so the lost key's turn comes.
  await agentKeys.retire();
  assert.ok((await s.db.query('SELECT disabled_at FROM hl_agent_keys WHERE key_id = $1', [lostId])).rows[0].disabled_at);
  assert.equal((await s.ledger.query('SELECT sealed FROM signer.agent_keys WHERE key_id = $1', [lostId])).rows[0].sealed, null);
  assert.equal((await s.db.query(`SELECT count(*)::int AS n FROM hl_agent_keys WHERE disabled_at IS NULL`)).rows[0].n, 25, 'the ids never made wait for room');
});

test('a shred racing a make of the same account\'s key shreds it', { skip }, async t => {
  const s = await setup(t);
  const a = await account(s.db);
  const id = `hl-agent-${'d'.repeat(32)}`;
  // The make lands between the shred's update and its read: the row is this account's, so it's shredded, not refused.
  const query = s.ledger.query;
  let raced = false;
  t.after(() => { s.ledger.query = query; });
  s.ledger.query = async function (text, params) {
    const r = await query.call(this, text, params);
    if (!raced && /^\s*UPDATE signer\.agent_keys SET sealed = NULL/.test(text) && r.rowCount === 0) {
      raced = true;
      await keystore.make({ venue: 'hyperliquid', key_id: id, account_id: String(a.id) });
    }
    return r;
  };
  const r = await keystore.shred({ venue: 'hyperliquid', key_id: id, account_id: String(a.id) });
  s.ledger.query = query;
  assert.ok(raced);
  assert.equal(r.shredded, true);
  assert.equal((await s.ledger.query('SELECT sealed FROM signer.agent_keys WHERE key_id = $1', [id])).rows[0].sealed, null);
  const other = await account(s.db);
  await assert.rejects(keystore.shred({ venue: 'hyperliquid', key_id: id, account_id: String(other.id) }), refused('wrong_agent'));
});

test('the daily check counts the wrap key\'s Decrypts against the signatures logged', { skip }, async t => {
  const s = await setup(t);
  await s.db.query('INSERT INTO accounts (wallet) VALUES ($1)', [OWNER]);
  const a = await account(s.db);
  const agent = await agentKeyFor(a);
  const k = await keyRow(s, agent);
  const now = new Date(new Date().setUTCHours(12, 0, 0, 0));
  const d1 = audit.dayBefore(now);
  const day = n => new Date(d1.from.getTime() - n * DAY);
  const iso = d => d.toISOString().slice(0, 10);
  await s.db.query('UPDATE hl_agent_keys SET created_at = $2 WHERE id = $1', [k.id, new Date(day(2).getTime() + 3600000)]);
  let decrypts = []; // { day, entry }
  let imports = [];
  const asked = [];
  audit.setTransportForTests(async req => {
    asked.push(req);
    if (req.url.includes('metadata.google.internal')) return { access_token: 'token' };
    const f = req.data.filter;
    const from = /timestamp>="([^"]+)"/.exec(f)[1].slice(0, 10);
    const ok = f.includes('protoPayload.status.code=0');
    if (/data_access/.test(f) && /methodName="Decrypt"/.test(f)) return { entries: decrypts.filter(e => e.day === from && (!ok || !e.refused)).map(e => e.entry) };
    if (/activity/.test(f)) return { entries: imports.filter(e => e.day === from).map(e => e.entry) };
    throw new Error(`no such query here: ${f}`); // no HSM ring is set
  });
  t.after(() => audit.setTransportForTests(null));
  const dec = (at, name = WRAP_KEY, refused = false) => ({ day: iso(at), refused, entry: { protoPayload: { resourceName: name } } });
  const logged = async (at, n) => {
    for (let i = 0; i < n; i++) await s.db.query(`INSERT INTO signer.hl_signatures (agent, account, digest, kind, action, signed_at) VALUES ($1, $1, $2, 'order', '{}', $3)`, [agent, `0x${i}`, at]); // the signing service's own record
  };
  const alerts = async () => (await s.db.query(`SELECT title, detail::text AS body FROM monitor_alerts WHERE kind = 'kms_audit' ORDER BY created_at`)).rows;

  // Two days before yesterday: two signatures, two Decrypts (one logged against the key's version): matched.
  const at2 = new Date(day(2).getTime() + 3600000);
  await logged(at2, 2);
  // And one signature with a GMX subaccount key (signer/gmx.js), sealed under the same wrap key: its Decrypt is matched too.
  await s.db.query(`INSERT INTO signer.gmx_signatures (subaccount, account, tx_hash, kind, tx, signed_at) VALUES ($1, $1, '0xg', 'open', '{}', $2)`, ['0x' + '6d'.repeat(20), at2]);
  // And one with an account's Aster key (signer/aster.js), sealed under it too.
  const asterKey = '0x' + 'a5'.repeat(20);
  await s.db.query(`INSERT INTO aster_agent_keys (id, account_id, key_id, status, address, created_at) VALUES (gen_random_uuid(), $1, $2, 'ready', $3, $4)`, [a.id, `aster-agent-${'a5'.repeat(16)}`, asterKey, at2]);
  await s.db.query(`INSERT INTO signer.aster_signatures (agent, account, digest, action, request, signed_at) VALUES ($1, $1, '0xa', 'order', '', $2)`, [asterKey, at2]);
  decrypts = [dec(at2), dec(at2, `${WRAP_KEY}/cryptoKeyVersions/1`), dec(at2), dec(at2)];
  // The day before yesterday: one signature, three Decrypts, and one refused (not counted). Yesterday: one signature,
  // no Decrypt in the log.
  const at1 = new Date(day(1).getTime() + 3600000);
  await logged(at1, 1);
  decrypts.push(dec(at1), dec(at1), dec(at1), dec(at1, WRAP_KEY, true));
  await logged(new Date(d1.from.getTime() + 3600000), 1);
  // A key imported onto the wrap key's ring.
  imports = [dec(at1, 'projects/rektbull-test/locations/us-central1/keyRings/signer/importJobs/j1')];

  const out = await audit.tick({ now });
  const byDay = Object.fromEntries(out.map(r => [r.day, r]));
  assert.equal(byDay[iso(day(2))].kms_count, 4);
  assert.deepEqual(byDay[iso(day(2))].unmatched, [], 'one Decrypt per signature, GMX\'s and Aster\'s counted with Hyperliquid\'s');
  const over = byDay[iso(day(1))].unmatched;
  assert.deepEqual(over.map(u => [u.key_version, u.kms, u.excess]).slice(0, 1), [[WRAP_KEY, 3, 2]]);
  assert.match(over[0].why, /opened sealed agent keys more often than the signing service signed/);
  assert.ok(over.some(u => /import/.test(u.why)), 'a key import on the wrap key\'s ring');
  const missing = byDay[iso(d1.from)].unmatched;
  assert.equal(missing.length, 1);
  assert.ok(missing[0].unchecked);
  assert.match(missing[0].why, /no Decrypt on the wrap key/);

  // Only successful Decrypts on the wrap key itself (and its versions) are counted; imports on its ring are looked for.
  const decryptQuery = asked.find(r => /methodName="Decrypt"/.test(r.data?.filter || '')).data.filter;
  assert.ok(decryptQuery.includes(`(protoPayload.resourceName="${WRAP_KEY}" OR protoPayload.resourceName:"${WRAP_KEY}/")`));
  assert.ok(decryptQuery.includes('(NOT protoPayload.status.code:* OR protoPayload.status.code=0)'));
  assert.ok(asked.some(r => /activity/.test(r.data?.filter || '') && r.data.filter.includes('resourceName:"projects/rektbull-test/locations/us-central1/keyRings/signer/"')));
  assert.ok(!asked.some(r => /AsymmetricSign/.test(r.data?.filter || '')), 'no HSM ring, no HSM query');

  const a2 = await alerts();
  assert.equal(a2.length, 2);
  assert.match(a2[0].title, /more often than RektBull signed/);
  assert.match(a2[0].body, /agent wrap key/);
  assert.match(a2[1].title, /couldn't count/);
});

test('a day with no Decrypt shows the log is off only when a request that day had time to be opened, and none was tried', { skip }, async t => {
  const s = await setup(t);
  await s.db.query('INSERT INTO accounts (wallet) VALUES ($1)', [OWNER]);
  const a = await account(s.db);
  const agent = await agentKeyFor(a);
  const k = await keyRow(s, agent);
  const now = new Date(new Date().setUTCHours(12, 0, 0, 0));
  const d1 = audit.dayBefore(now);
  const d2 = new Date(d1.from.getTime() - DAY);
  const iso = d => d.toISOString().slice(0, 10);
  await s.db.query('UPDATE hl_agent_keys SET created_at = $2 WHERE id = $1', [k.id, new Date(d2.getTime() + 60000)]);
  const decrypts = [];
  audit.setTransportForTests(async req => {
    if (req.url.includes('metadata.google.internal')) return { access_token: 'token' };
    const f = req.data.filter;
    const from = /timestamp>="([^"]+)"/.exec(f)[1].slice(0, 10);
    const ok = f.includes('protoPayload.status.code=0');
    if (/methodName="Decrypt"/.test(f)) return { entries: decrypts.filter(e => e.day === from && (!ok || !e.refused)).map(() => ({ protoPayload: { resourceName: WRAP_KEY } })) };
    return { entries: [] };
  });
  t.after(() => audit.setTransportForTests(null));
  const logged = at => s.db.query(`INSERT INTO signer.hl_signatures (agent, account, digest, kind, action, signed_at) VALUES ($1, $1, $2, 'order', '{}', $3)`, [agent, `0x${at.getTime()}`, at]);
  // The day before yesterday: one request, refused by KMS (the wrap key disabled): the log is on, nothing was opened.
  await logged(new Date(d2.getTime() + 3600000));
  decrypts.push({ day: iso(d2), refused: true });
  // Yesterday: its only request logged two minutes before midnight, opened just after it (today).
  await logged(new Date(d1.to.getTime() - 120000));
  decrypts.push({ day: iso(d1.to) });
  const out = await audit.tick({ now });
  const byDay = Object.fromEntries(out.map(r => [r.day, r]));
  assert.deepEqual(byDay[iso(d2)].unmatched, [], 'a refused Decrypt shows the log is on');
  assert.deepEqual(byDay[iso(d1.from)].unmatched, [], 'a request in the day\'s last minutes may be opened after midnight');
});
