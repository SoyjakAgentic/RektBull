/**
 * One Hyperliquid agent key per grant (hyperliquid/agentKeys.js) and the daily check against KMS's audit log
 * (hyperliquid/agentKeyAudit.js), against Postgres (TEST_DATABASE_URL), a stand-in KMS and a stand-in Hyperliquid:
 *   - who may ask for a key, how often, and how many may be open;
 *   - a key is made in an HSM in KMS, never imported, and belongs to one account and one grant for good;
 *   - nothing is signed unless Hyperliquid names this account as the one the grant's key trades for;
 *   - keys are disabled once their grant ends, or after 24 hours unapproved; grants on the old shared agent end;
 *   - the daily check alerts the owners about signatures RektBull didn't ask for, and when it can't run.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const { fakeKms, agentKeyFor, RING } = require('./helpers/fakeKms');

const DB = process.env.TEST_DATABASE_URL;
const OWNER = ethers.Wallet.createRandom().address.toLowerCase();
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', PUBLIC_URL: 'https://rektbull.test', DATABASE_URL: DB || '',
  HL_ENABLED: 'true', HL_NETWORK: 'testnet', HL_AUTO_ENABLED: 'true', KMS_HL_AGENT_KEY_RING: RING, HL_WEIGHT_PER_MINUTE: '100000',
  HL_AGENT_KEYS_PER_ACCOUNT_DAY: '2', HL_AGENT_KEYS_MAX: '3', ADMIN_WALLETS: OWNER,
});
require('../src/providers/llama').protocols = async () => [];
const H = require('../public/hl-core.js');
const hl = require('../src/providers/hyperliquid');
const auto = require('../src/hyperliquid/auto');
const agentKeys = require('../src/hyperliquid/agentKeys');
const audit = require('../src/hyperliquid/agentKeyAudit');

const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'hyperliquid', `${name}.json`), 'utf8'));
const DAY = 86400000;
const LIMITS = { max_trade_usd: 500, max_day_usd: 800, max_leverage: 5, markets: null };

async function setup(t, kmsOpts) {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  require('../src/admin/settings').reset();
  for (const v of ['hyperliquid', 'hyperliquid_auto']) await require('../src/compliance/regions').set(v, [], { wallet: '0xtest', reason: 'tests run from no country' });
  const kms = fakeKms(kmsOpts);
  agentKeys.setClientForTests(kms);
  t.after(() => agentKeys.setClientForTests(null));
  const s = { db, kms, sent: [], roles: new Map(), listed: new Map() };
  hl._reset();
  auto._resetNonce();
  hl.setTransport(hlTransport(s));
  return s;
}

async function account(db) {
  const user = ethers.Wallet.createRandom();
  const { rows: [a] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [user.address.toLowerCase()]);
  return { ...a, user };
}

/** The user's own wallet approving `agent`, as the page sends it. */
async function approval(a, agent) {
  const action = H.approveAgentAction({ mainnet: false, signatureChainId: 42161, agentAddress: agent, name: auto.AGENT_NAME, validUntilMs: Date.now() + 20 * DAY, nonce: Date.now() });
  const td = H.userTypedData(action);
  return { action, nonce: action.nonce, signature: H.wireSignature(await a.user.signTypedData(td.domain, td.types, td.message)) };
}

/** An account with a grant on its own key, approved on (stand-in) Hyperliquid. */
async function granted(s) {
  const a = await account(s.db);
  const agent = await agentKeyFor(a);
  s.listed.set(a.wallet, [agent]);
  s.roles.set(agent, { role: 'agent', data: { user: a.wallet } });
  const g = await auto.grant(a, { approval: await approval(a, agent), limits: LIMITS });
  return { a, agent, g };
}

test.after(() => DB && require('../src/config/db').getPool().end());

test('who may ask for a key, how often, and how many may be open', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const a = await account(s.db);
  await assert.rejects(agentKeys.prepare(a, { fundsUsd: 5 }), err => err.code === 'no_funds');
  const k1 = await agentKeys.prepare(a, { fundsUsd: 50 });
  assert.equal(k1.status, 'requested');
  assert.equal((await agentKeys.prepare(a, { fundsUsd: 50 })).id, k1.id, 'an open key is offered again, not a new one');
  // Two asked at once: one key.
  const both = await Promise.all([agentKeys.prepare(a, { fundsUsd: 50 }), agentKeys.prepare(a, { fundsUsd: 50 })]);
  assert.deepEqual(both.map(k => k.id), [k1.id, k1.id]);

  // A day's most per account (2 here): once the open one is used up, one more, then none until tomorrow.
  await s.db.query(`UPDATE hl_agent_keys SET status = 'unused', ended_at = now() WHERE id = $1`, [k1.id]);
  const k2 = await agentKeys.prepare(a, { fundsUsd: 50 });
  assert.notEqual(k2.id, k1.id);
  await s.db.query(`UPDATE hl_agent_keys SET status = 'unused', ended_at = now() WHERE id = $1`, [k2.id]);
  await assert.rejects(agentKeys.prepare(a, { fundsUsd: 50 }), err => err.code === 'too_many_keys' && err.status === 429);

  // The most open across RektBull (3 here): a fourth account waits.
  for (let i = 0; i < 3; i++) await agentKeys.prepare(await account(s.db), { fundsUsd: 50 });
  await assert.rejects(agentKeys.prepare(await account(s.db), { fundsUsd: 50 }), err => err.code === 'keys_full' && err.status === 503);
  assert.equal(s.kms.calls.length, 0, 'the API asks; it never calls KMS');
});

test('a key is made in an HSM in KMS, never imported; pending keys are read later', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  let s = await setup(t, { pendingReads: 1 });
  const a = await account(s.db);
  await agentKeys.prepare(a, { fundsUsd: 50 });
  await agentKeys.provision();
  assert.equal((await agentKeys.current(a)).status, 'requested', 'KMS is still generating it');
  await agentKeys.provision();
  const k = await agentKeys.current(a);
  assert.equal(k.status, 'ready'); assert.match(k.agent_address, /^0x[0-9a-f]{40}$/);
  const made = [...s.kms.keys.values()][0];
  assert.deepEqual([made.protectionLevel, made.algorithm, made.destroyAfter, made.labels.purpose], ['HSM', 'EC_SIGN_SECP256K1_SHA256', 30 * 86400, 'hl-agent']);
  assert.equal(s.kms.calls.filter(c => c[0] === 'createCryptoKey').length, 1, 'made once, though read twice');

  // A key KMS shows as imported, or as a software key: refused and disabled, never offered.
  for (const opts of [{ imported: true }, { protectionLevel: 'SOFTWARE' }]) {
    s = await setup(t, opts);
    const b = await account(s.db);
    await agentKeys.prepare(b, { fundsUsd: 50 });
    await agentKeys.provision();
    const r = await agentKeys.current(b);
    assert.equal(r.status, 'failed'); assert.equal(r.agent_address, null);
    assert.equal(s.kms.calls.filter(c => c[0] === 'updateCryptoKeyVersion' && c[2] === 'DISABLED').length, 1);
  }
});

test('a key belongs to one account and one grant for good', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const { a, agent, g } = await granted(s);
  assert.equal(g.agent_address, agent);
  // Another account can't approve it, and the same account can't approve it for a second grant.
  const b = await account(s.db);
  const n = s.sent.length;
  await assert.rejects(auto.grant(b, { approval: await approval(b, agent), limits: LIMITS }), err => err.code === 'wrong_agent');
  await assert.rejects(auto.grant(a, { approval: await approval(a, agent), limits: LIMITS }), err => err.code === 'wrong_agent');
  assert.equal(s.sent.length, n, 'nothing relayed to Hyperliquid for either');
  // Approving through the plain relay: refused for any of RektBull's keys.
  assert.equal(await agentKeys.isOurs(agent), true);
  // A new grant takes a new key; the first is disabled on the next pass.
  const agent2 = await agentKeyFor(a);
  assert.notEqual(agent2, agent);
  s.listed.set(a.wallet, [agent2]);
  s.roles.set(agent2, { role: 'agent', data: { user: a.wallet } });
  await auto.queue(a, { coin: 'BTC', side: 'long', size_usd: 100, leverage: 2 });
  await auto.grant(a, { approval: await approval(a, agent2), limits: LIMITS });
  const { rows: [q] } = await s.db.query(`SELECT status FROM hl_auto_intents WHERE account_id = $1`, [a.id]);
  assert.equal(q.status, 'cancelled', 'what the old grant queued isn\'t sent with the new key');
  await auto.tick();
  assert.equal(s.kms.stateOf(agent), 'DISABLED');
  assert.equal(s.kms.stateOf(agent2), 'ENABLED');
});

test('nothing is signed unless Hyperliquid names this account as the one the key trades for', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const { a, agent } = await granted(s);
  // Listed on the account, but Hyperliquid says the key trades for someone else.
  s.roles.set(agent, { role: 'agent', data: { user: '0x' + '99'.repeat(20) } });
  await auto.queue(a, { coin: 'BTC', side: 'long', size_usd: 100, leverage: 2 });
  const n = s.sent.length;
  await auto.tick();
  assert.equal(s.sent.length, n, 'nothing signed or sent');
  const { rows: [i] } = await s.db.query(`SELECT status, error FROM hl_auto_intents WHERE account_id = $1`, [a.id]);
  assert.equal(i.status, 'failed'); assert.match(i.error, /doesn't show RektBull's agent as trading for your account/);
  const { rows: [g] } = await s.db.query(`SELECT status FROM hl_auto_grants WHERE account_id = $1`, [a.id]);
  assert.equal(g.status, 'revoked');
  await auto.tick();
  assert.equal(s.kms.stateOf(agent), 'DISABLED');

  // Its role couldn't be read: nothing sent, and the grant stays (it may only be Hyperliquid being slow).
  const c = await granted(s);
  s.roles.set(c.agent, null);
  hl.setTransport((orig => async (p, body) => (body?.type === 'userRole' ? Promise.reject(Object.assign(new Error('timeout'), { code: 'ECONNABORTED' })) : orig(p, body)))(hlTransport(s)));
  await auto.queue(c.a, { coin: 'BTC', side: 'long', size_usd: 100, leverage: 2 });
  const m = s.sent.length;
  await auto.tick();
  assert.equal(s.sent.length, m);
  const { rows: [g2] } = await s.db.query(`SELECT status FROM hl_auto_grants WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1`, [c.a.id]);
  assert.equal(g2.status, 'active');

  // Each signature is logged first, under the grant's own key's address.
  hl.setTransport(hlTransport(s));
  s.roles.set(c.agent, { role: 'agent', data: { user: c.a.wallet } });
  await auto.queue(c.a, { coin: 'ETH', side: 'long', size_usd: 100, leverage: 2 });
  await auto.tick();
  const { rows: logged } = await s.db.query('SELECT DISTINCT signer FROM key_signatures');
  assert.deepEqual(logged.map(r => r.signer), [c.agent]);
});

/** The setup's stand-in Hyperliquid again (after a test swapped it). */
function hlTransport(s) {
  return async (p, body) => {
    if (p === '/exchange') {
      s.sent.push(body);
      if (body.action.type === 'order') return { status: 'ok', response: { type: 'order', data: { statuses: body.action.orders.map(o => ({ filled: { totalSz: o.s, avgPx: o.p, oid: 1 } })) } } };
      return { status: 'ok', response: { type: 'default' } };
    }
    if (body.type === 'userRole') return s.roles.get(body.user) || { role: 'missing' };
    if (body.type === 'extraAgents') return (s.listed.get(body.user) || []).map(address => ({ name: auto.AGENT_NAME, address, validUntil: Date.now() + DAY }));
    if (body.type === 'clearinghouseState') return { marginSummary: { accountValue: '1000', totalMarginUsed: '0', totalNtlPos: '0' }, withdrawable: '1000', assetPositions: [], time: Date.now() };
    return { metaAndAssetCtxs: fixture('metaAndAssetCtxs'), frontendOpenOrders: [], maxBuilderFee: 100 }[body.type];
  };
}

test('unapproved keys are disabled after 24 hours; grants on the old shared agent end', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const a = await account(s.db);
  const agent = await agentKeyFor(a);
  await s.db.query(`UPDATE hl_agent_keys SET created_at = now() - interval '25 hours'`);
  assert.equal(await agentKeys.current(a).then(k => k.status), 'ready');
  await auto.tick();
  assert.equal((await agentKeys.current(a)).status, 'unused');
  assert.equal(s.kms.stateOf(agent), 'DISABLED');
  // Too late to approve it now.
  await assert.rejects(auto.grant(a, { approval: await approval(a, agent), limits: LIMITS }), err => err.code === 'wrong_agent');
  // A request KMS never got to: closed without a KMS key to disable.
  const b = await account(s.db);
  await agentKeys.prepare(b, { fundsUsd: 50 });
  await s.db.query(`UPDATE hl_agent_keys SET created_at = now() - interval '25 hours' WHERE account_id = $1`, [b.id]);
  await auto.tick();
  const { rows: [r] } = await s.db.query('SELECT status, disabled_at FROM hl_agent_keys WHERE account_id = $1', [b.id]);
  assert.equal(r.status, 'unused'); assert.ok(r.disabled_at);

  // A grant from before per-grant keys (no key of its own): ended, its queue cancelled, nothing signed.
  const c = await account(s.db);
  const { rows: [old] } = await s.db.query(
    `INSERT INTO hl_auto_grants (id, account_id, wallet, agent_address, valid_until, max_trade_usd, max_day_usd, max_leverage)
     VALUES (gen_random_uuid(), $1, $2, $3, now() + interval '10 days', 100, 200, 2) RETURNING id`, [c.id, c.wallet, '0x' + '77'.repeat(20)]);
  await s.db.query(`INSERT INTO hl_auto_intents (id, account_id, grant_id, coin, side, size_usd, leverage, source) VALUES (gen_random_uuid(), $1, $2, 'BTC', 'long', 50, 1, 'user')`, [c.id, old.id]);
  const n = s.sent.length;
  await auto.tick();
  assert.equal(s.sent.length, n);
  const { rows: [og] } = await s.db.query('SELECT status FROM hl_auto_grants WHERE id = $1', [old.id]);
  assert.equal(og.status, 'revoked');
  const { rows: [oi] } = await s.db.query('SELECT status, error FROM hl_auto_intents WHERE grant_id = $1', [old.id]);
  assert.equal(oi.status, 'cancelled'); assert.match(oi.error, /its own agent key/);
});

test('the daily check against KMS\'s audit log', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await s.db.query('INSERT INTO accounts (wallet) VALUES ($1)', [OWNER]);
  const { a, agent } = await granted(s);
  const { rows: [k] } = await s.db.query('SELECT * FROM hl_agent_keys WHERE address = $1', [agent]);
  const now = new Date();
  const d = audit.dayBefore(now);
  const at = new Date(d.from.getTime() + 3600000);
  await s.db.query(`INSERT INTO key_signatures (signer, digest, purpose, created_at) VALUES ($1, '0x01', 'hl:x:order', $2), ($1, '0x02', 'hl:x:order', $2)`, [agent, at]);
  let entries = [];
  let imports = [];
  const asked = [];
  audit.setTransportForTests(async req => {
    asked.push(req);
    if (req.url.includes('metadata.google.internal')) return { access_token: 'token' };
    return { entries: /data_access/.test(req.data.filter) ? entries : imports };
  });
  t.after(() => audit.setTransportForTests(null));

  // Two signatures in KMS's log, two asked for: all matched, and the day isn't checked again.
  entries = [1, 2].map(() => ({ protoPayload: { resourceName: k.key_version } }));
  let out = await audit.tick({ now });
  assert.deepEqual([out.kms_count, out.logged_count, out.unmatched.length], [2, 2, 0]);
  assert.match(asked[1].data.filter, /methodName="AsymmetricSign"/);
  assert.match(asked[1].data.filter, new RegExp(`resourceName:"${RING}/"`));
  assert.match(asked.at(-1).data.filter, /activity.*methodName="CreateImportJob" OR protoPayload.methodName="ImportCryptoKeyVersion"/);
  assert.equal(await audit.tick({ now }), null, 'once a day');

  // KMS signed three times, RektBull asked twice; and a key on the ring RektBull doesn't know: the owners are alerted.
  await s.db.query('DELETE FROM kms_audit_runs');
  entries = [1, 2, 3].map(() => ({ protoPayload: { resourceName: k.key_version } })).concat([{ protoPayload: { resourceName: `${RING}/cryptoKeys/stray/cryptoKeyVersions/1` } }]);
  imports = [{ protoPayload: { resourceName: `${RING}/importJobs/j1` } }];
  out = await audit.tick({ now });
  assert.equal(out.unmatched.length, 3);
  assert.deepEqual(out.unmatched.map(u => [u.kms, u.logged]), [[3, 2], [1, 0], [1, 0]]);
  assert.match(out.unmatched[2].why, /key import/);
  const { rows: alerts } = await s.db.query(`SELECT kind, title, detail FROM monitor_alerts WHERE kind = 'kms_audit'`);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].title, /didn't ask for/);
  assert.equal(alerts[0].detail.reasons[0].source, audit.SOURCE);

  // The log can't be read: the owners are told, and it's tried again on the next pass.
  await s.db.query('DELETE FROM kms_audit_runs');
  audit.setTransportForTests(async req => { if (req.url.includes('metadata')) throw new Error('no metadata server'); return {}; });
  out = await audit.tick({ now });
  assert.match(out.error, /no metadata server/);
  const { rows: failed } = await s.db.query(`SELECT title FROM monitor_alerts WHERE kind = 'kms_audit' AND title LIKE '%couldn''t be checked%'`);
  assert.equal(failed.length, 1);
  audit.setTransportForTests(async req => (req.url.includes('metadata') ? { access_token: 't' } : { entries: [] }));
  out = await audit.tick({ now });
  assert.equal(out.error, undefined);
  assert.ok(a);
});
