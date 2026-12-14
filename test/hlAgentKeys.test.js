/**
 * One Hyperliquid agent key per grant (hyperliquid/agentKeys.js), kept as HSM keys in KMS (HL_AGENT_KEY_STORAGE=hsm;
 * sealed keys, the default, are in hlAgentKeyEnvelope.test.js), and the daily check against KMS's audit log
 * (hyperliquid/agentKeyAudit.js), against Postgres (TEST_DATABASE_URL), a stand-in KMS and a stand-in Hyperliquid:
 *   - who may ask for a key, how often, and how many may be open;
 *   - a key is made in an HSM in KMS, never imported, and belongs to one account and one grant for good;
 *   - nothing is signed unless Hyperliquid names this account as the one the grant's key trades for;
 *   - keys are disabled once their grant ends, or after 24 hours unapproved;
 *   - the daily check alerts the owners about signatures RektBull didn't ask for, and when it can't run.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { giveAiCredits } = require('./helpers/aiCredits');
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const { fakeKms, agentKeyFor, RING } = require('./helpers/fakeKms');

const DB = process.env.TEST_DATABASE_URL;
const OWNER = ethers.Wallet.createRandom().address.toLowerCase();
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', PUBLIC_URL: 'https://rektbull.test', DATABASE_URL: DB || '',
  HL_ENABLED: 'true', HL_NETWORK: 'testnet', HL_AUTO_ENABLED: 'true', HL_AGENT_KEY_STORAGE: 'hsm', KMS_HL_AGENT_KEY_RING: RING, HL_WEIGHT_PER_MINUTE: '100000',
  HL_AGENT_KEYS_PER_ACCOUNT_DAY: '2', HL_AGENT_KEYS_MAX: '3', ADMIN_WALLETS: OWNER,
});
require('../src/providers/llama').protocols = async () => [];
const H = require('../public/hl-core.js');
const hl = require('../src/providers/hyperliquid');
const auto = require('../src/hyperliquid/auto');
const agentKeys = require('../src/hyperliquid/agentKeys');
const audit = require('../src/hyperliquid/agentKeyAudit');
const hlSigner = require('./helpers/hlSigner');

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
  await hlSigner.freshLedger(t); // the signing service's own records
  t.after(hlSigner.outsidePrices(() => fixture('metaAndAssetCtxs')));
  const s = { db, kms, sent: [], roles: new Map(), listed: new Map() };
  hl._reset();
  auto._resetNonce();
  hl.setTransport(hlTransport(s));
  return s;
}

async function account(db) {
  const user = ethers.Wallet.createRandom();
  const { rows: [a] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [user.address.toLowerCase()]);
  await giveAiCredits(db, a.id); // the agent-key fee (hyperliquid/keyFee.js)
  return { ...a, user };
}

/** The user's own wallet approving `agent`, as the page sends it. */
async function approval(a, agent) {
  const action = H.approveAgentAction({ mainnet: false, signatureChainId: 42161, agentAddress: agent, name: auto.AGENT_NAME, validUntilMs: Date.now() + 20 * DAY, nonce: Date.now() });
  const td = H.userTypedData(action);
  return { action, nonce: action.nonce, signature: H.wireSignature(await a.user.signTypedData(td.domain, td.types, td.message)) };
}

/** What the page sends to grant: the approval, and the terms the same wallet signed for the same agent and end. */
async function grantBody(a, agent, keyFeeUsd = 3) {
  const ap = await approval(a, agent);
  const terms = await hlSigner.signedTerms(a.user, { agent, validUntil: Number(ap.action.agentName.split(" valid_until ")[1]), limits: LIMITS });
  return { approval: ap, terms, key_fee_usd: keyFeeUsd };
}

/** An account with a grant on its own key, approved on (stand-in) Hyperliquid. */
async function granted(s) {
  const a = await account(s.db);
  const agent = await agentKeyFor(a);
  s.listed.set(a.wallet, [agent]);
  s.roles.set(agent, { role: 'agent', data: { user: a.wallet } });
  const g = await auto.grant(a, await grantBody(a, agent, 3));
  return { a, agent, g };
}

test.after(() => DB && require('../src/config/db').getPool().end());

test('an approval is refused, never kept waiting, while the owner\'s reshred holds its lock', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const keyFee = require('../src/hyperliquid/keyFee');
  // A renewal: the account's grant on key A, and a new key B being approved.
  const { a, g } = await granted(s);
  const agent = await agentKeyFor(a);
  s.listed.set(a.wallet, [agent]);
  s.roles.set(agent, { role: 'agent', data: { user: a.wallet } });
  const before = await keyFee.credits(a.id);
  const approvals = () => s.sent.filter(b => b.action?.type === 'approveAgent').length;
  const { Client } = require('pg');
  const owner = new Client({ connectionString: DB });
  await owner.connect();
  t.after(() => owner.end().catch(() => {}));
  const unchanged = async () => {
    assert.deepEqual((await s.db.query('SELECT id, status FROM hl_auto_grants')).rows, [{ id: g.id, status: 'active' }], 'the old grant stays, no new one');
    assert.equal((await s.db.query('SELECT status FROM hl_agent_keys WHERE address = $1', [agent])).rows[0].status, 'ready');
    assert.deepEqual(await keyFee.credits(a.id), before, 'the fee given back');
  };
  // `reshred` running already: refused before anything goes to Hyperliquid.
  await owner.query('SELECT pg_advisory_lock($1)', [agentKeys.RESTORE_LOCK_ID]);
  const sent = approvals();
  await assert.rejects(auto.grant(a, await grantBody(a, agent, 3)), err => err.code === 'restoring' && err.status === 503);
  assert.equal(approvals(), sent, 'nothing sent to Hyperliquid');
  await unchanged();
  await owner.query('SELECT pg_advisory_unlock($1)', [agentKeys.RESTORE_LOCK_ID]);
  // `reshred` starting while the approval is at Hyperliquid: refused at once, not left holding a connection until it ends.
  s.onApprove = () => owner.query('SELECT pg_advisory_lock($1)', [agentKeys.RESTORE_LOCK_ID]);
  const started = Date.now();
  await assert.rejects(auto.grant(a, await grantBody(a, agent, 3)), err => err.code === 'restoring');
  assert.ok(Date.now() - started < 2000, 'not kept waiting');
  s.onApprove = null;
  await unchanged();
  await owner.query('SELECT pg_advisory_unlock($1)', [agentKeys.RESTORE_LOCK_ID]);
  // Once it's done, the same approval goes through.
  assert.equal((await auto.grant(a, await grantBody(a, agent, 3))).status, 'active');
  // The script's lock is the same number.
  assert.match(require('fs').readFileSync(require('path').join(__dirname, '..', 'scripts', 'hl-agent-keys.js'), 'utf8'), new RegExp(`RESTORE_LOCK_ID = ${agentKeys.RESTORE_LOCK_ID};`));
});

test('the trade pass never tells Telegram of cancellations: its own job does, once, to a chat still linked', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const { a, g } = await granted(s);
  const bot = require('../src/providers/telegramBot');
  const send = bot.send;
  t.after(() => { bot.send = send; });
  const said = [];
  bot.send = async (chat, text) => { said.push({ chat, text }); return new Promise(() => {}); }; // Telegram never answers
  await s.db.query(`INSERT INTO alert_channels (account_id, kind, target, verified_at) VALUES ($1, 'telegram', '4242', now())`, [a.id]);
  const cancelled = (chat, ago) => s.db.query(
    `INSERT INTO hl_auto_intents (id, grant_id, account_id, coin, side, size_usd, leverage, source, status, notify_chat, error, finished_at)
     VALUES (gen_random_uuid(), $1, $2, 'BTC', 'close', 50, 2, 'user', 'cancelled', $3, 'Cancelled: test.', now() - make_interval(mins => $4))`, [g.id, a.id, chat, ago]);
  await cancelled('4242', 1); // just now, linked
  await cancelled('4242', 90); // over an hour ago
  await cancelled('5555', 1); // a chat no longer linked to the account
  await auto.tick();
  assert.deepEqual(said, [], 'the pass sends nothing');
  const running = auto.notifyCancelled(); // its own job: Telegram hanging holds up only itself
  await new Promise(done => setTimeout(done, 200));
  assert.deepEqual(said.map(m => m.chat), ['4242']);
  assert.match(said[0].text, /^Not done: Close BTC\. Cancelled: test\./);
  void running;
  bot.send = async (chat, text) => { said.push({ chat, text }); return {}; };
  await auto.notifyCancelled();
  assert.equal(said.length, 1, 'each told once; the old one and the unlinked chat never');
  assert.equal((await s.db.query(`SELECT count(*)::int AS n FROM hl_auto_intents WHERE cancel_notified_at IS NULL`)).rows[0].n, 0);
  // Telegram refusing a message: it's unmarked and tried again next run, and the run goes on to the next one.
  await cancelled('4242', 2);
  await cancelled('4242', 1);
  let refuse = true;
  bot.send = async (chat, text) => { if (refuse) { refuse = false; throw new Error('telegram down'); } said.push({ chat, text }); return {}; };
  await auto.notifyCancelled();
  assert.equal(said.length, 2, 'the next one still sent');
  assert.equal((await s.db.query(`SELECT count(*)::int AS n FROM hl_auto_intents WHERE cancel_notified_at IS NULL`)).rows[0].n, 1, 'the refused one waits');
  await auto.notifyCancelled();
  assert.equal(said.length, 3, 'sent on the next run');
  assert.equal((await s.db.query(`SELECT count(*)::int AS n FROM hl_auto_intents WHERE cancel_notified_at IS NULL`)).rows[0].n, 0);
  // A chat Telegram keeps refusing, with 20 older notices: they go behind a newer one for another chat, every run.
  await s.db.query(`INSERT INTO alert_channels (account_id, kind, target, verified_at) VALUES ($1, 'telegram', '6666', now())`, [a.id]);
  for (let i = 0; i < 20; i++) await cancelled('6666', 30);
  bot.send = async (chat, text) => { if (chat === '6666') throw new Error('blocked by the user'); said.push({ chat, text }); return {}; };
  await auto.notifyCancelled(); // tries the 20, all refused
  await cancelled('4242', 1);
  await auto.notifyCancelled();
  assert.equal(said.length, 4, 'the newer one sent first, not crowded out');
  assert.equal(said[3].chat, '4242');
  // The job is run on its own, beside the trade pass.
  assert.equal(require('../src/admin/jobs').JOBS.hl_telegram_cancelled.role, 'trade');
  assert.match(require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'server.js'), 'utf8'), /jobs\.run\('hl_telegram_cancelled', \(\) => require\('\.\/hyperliquid\/auto'\)\.notifyCancelled\(\)\)/);
});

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
  await assert.rejects(auto.grant(b, await grantBody(b, agent, 3)), err => err.code === 'wrong_agent');
  await assert.rejects(auto.grant(a, await grantBody(a, agent, 3)), err => err.code === 'wrong_agent');
  assert.equal(s.sent.length, n, 'nothing relayed to Hyperliquid for either');
  // Approving through the plain relay: refused for any of RektBull's keys.
  assert.equal(await agentKeys.isOurs(agent), true);
  // A new grant takes a new key; the first is disabled on the next pass.
  const agent2 = await agentKeyFor(a);
  assert.notEqual(agent2, agent);
  s.listed.set(a.wallet, [agent2]);
  s.roles.set(agent2, { role: 'agent', data: { user: a.wallet } });
  await auto.queue(a, { coin: 'BTC', side: 'long', size_usd: 100, leverage: 2 });
  await auto.grant(a, await grantBody(a, agent2, 3));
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
      if (s.refuseApprove && body.action.type === 'approveAgent') return { status: 'err', response: 'Hyperliquid refused the approval' };
      if (s.onApprove && body.action.type === 'approveAgent') await s.onApprove();
      if (body.action.type === 'order') return { status: 'ok', response: { type: 'order', data: { statuses: body.action.orders.map(o => ({ filled: { totalSz: o.s, avgPx: o.p, oid: 1 } })) } } };
      return { status: 'ok', response: { type: 'default' } };
    }
    if (body.type === 'userRole') return s.roles.get(body.user) || { role: 'missing' };
    if (body.type === 'extraAgents') return (s.listed.get(body.user) || []).map(address => ({ name: auto.AGENT_NAME, address, validUntil: Date.now() + DAY }));
    if (body.type === 'clearinghouseState') return { marginSummary: { accountValue: '1000', totalMarginUsed: '0', totalNtlPos: '0' }, withdrawable: '1000', assetPositions: [], time: Date.now() };
    const v = { metaAndAssetCtxs: fixture('metaAndAssetCtxs'), frontendOpenOrders: [], maxBuilderFee: 100 }[body.type];
    return v !== undefined ? v : hlSigner.answer(body, fixture('metaAndAssetCtxs'));
  };
}

test('unapproved keys are disabled after 24 hours', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const a = await account(s.db);
  const agent = await agentKeyFor(a);
  await s.db.query(`UPDATE hl_agent_keys SET created_at = now() - interval '25 hours'`);
  assert.equal(await agentKeys.current(a).then(k => k.status), 'ready');
  await auto.tick();
  assert.equal((await agentKeys.current(a)).status, 'unused');
  assert.equal(s.kms.stateOf(agent), 'DISABLED');
  // Too late to approve it now.
  await assert.rejects(auto.grant(a, await grantBody(a, agent, 3)), err => err.code === 'wrong_agent');
  // A request KMS never got to: closed without a KMS key to disable.
  const b = await account(s.db);
  await agentKeys.prepare(b, { fundsUsd: 50 });
  await s.db.query(`UPDATE hl_agent_keys SET created_at = now() - interval '25 hours' WHERE account_id = $1`, [b.id]);
  await auto.tick();
  const { rows: [r] } = await s.db.query('SELECT status, disabled_at FROM hl_agent_keys WHERE account_id = $1', [b.id]);
  assert.equal(r.status, 'unused'); assert.ok(r.disabled_at);

});

test('the most open keys holds for accounts asking at once; a grant ends with its key', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  let s = await setup(t);
  // Two keys open of the most (3): three accounts ask at once, and only one gets the last place.
  for (let i = 0; i < 2; i++) await agentKeys.prepare(await account(s.db), { fundsUsd: 50 });
  const asked = await Promise.allSettled([0, 1, 2].map(async () => agentKeys.prepare(await account(s.db), { fundsUsd: 50 })));
  assert.equal(asked.filter(r => r.status === 'fulfilled').length, 1);
  assert.ok(asked.filter(r => r.status === 'rejected').every(r => r.reason.code === 'keys_full'));

  // A key the owner disables in KMS (to stop one account at once): its next order sends nothing, and the grant ends, so
  // re-enabling the key never restarts trading.
  s = await setup(t);
  const { a, agent } = await granted(s);
  const { rows: [k] } = await s.db.query('SELECT key_version FROM hl_agent_keys WHERE address = $1', [agent]);
  s.kms.keys.get(k.key_version).state = 'DISABLED';
  await auto.queue(a, { coin: 'BTC', side: 'long', size_usd: 100, leverage: 2 });
  const n = s.sent.length;
  await auto.tick();
  assert.equal(s.sent.length, n, 'nothing signed or sent');
  const { rows: [i] } = await s.db.query(`SELECT status, error FROM hl_auto_intents WHERE account_id = $1`, [a.id]);
  assert.equal(i.status, 'failed'); assert.match(i.error, /disabled in KMS/);
  const { rows: [g] } = await s.db.query(`SELECT status FROM hl_auto_grants WHERE account_id = $1`, [a.id]);
  assert.equal(g.status, 'revoked');

  // Automatic trading switched off: a grant that ended still has its key disabled.
  const b = await granted(s);
  await auto.revoke(b.a);
  const env = require('../src/config/env');
  const was = env.hlAutoEnabled;
  env.hlAutoEnabled = false;
  try { await auto.tick(); } finally { env.hlAutoEnabled = was; }
  assert.equal(s.kms.stateOf(b.agent), 'DISABLED');

  // A key with under a minute of its 24 hours left: refused before the approval goes to Hyperliquid.
  const c = await account(s.db);
  const late = await agentKeyFor(c);
  await s.db.query(`UPDATE hl_agent_keys SET created_at = now() - interval '23 hours 59 minutes 30 seconds' WHERE account_id = $1`, [c.id]);
  const m = s.sent.length;
  await assert.rejects(auto.grant(c, await grantBody(c, late, 3)), err => err.code === 'wrong_agent');
  assert.equal(s.sent.length, m, 'the approval wasn\'t sent');
});

test('the daily check against KMS\'s audit log', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await s.db.query('INSERT INTO accounts (wallet) VALUES ($1)', [OWNER]);
  const { agent } = await granted(s);
  const { rows: [k] } = await s.db.query('SELECT * FROM hl_agent_keys WHERE address = $1', [agent]);
  const now = new Date(new Date().setUTCHours(12, 0, 0, 0)); // midday: in the minutes after midnight yesterday isn't over yet
  const d1 = audit.dayBefore(now); // yesterday
  const day = n => new Date(d1.from.getTime() - n * DAY); // n days before yesterday
  // The key was asked for three days before yesterday: every day from then on is checked, oldest first.
  await s.db.query(`UPDATE hl_agent_keys SET created_at = $2 WHERE id = $1`, [k.id, new Date(day(3).getTime() + 3600000)]);
  const sig = (n, at) => ({ day: at.toISOString().slice(0, 10), entry: { protoPayload: { resourceName: n } } });
  let kmsLog = []; // { day, entry }
  let imports = [];
  let fail = null;
  const asked = [];
  audit.setTransportForTests(async req => {
    asked.push(req);
    if (fail) throw new Error(fail);
    if (req.url.includes('metadata.google.internal')) return { access_token: 'token' };
    const from = /timestamp>="([^"]+)"/.exec(req.data.filter)[1].slice(0, 10);
    return { entries: /data_access/.test(req.data.filter) ? kmsLog.filter(e => e.day === from).map(e => e.entry) : imports.filter(e => e.day === from).map(e => e.entry) };
  });
  t.after(() => audit.setTransportForTests(null));
  const runs = async () => (await s.db.query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, kms_count, logged_count, unmatched, error, notified_at FROM kms_audit_runs ORDER BY day`)).rows;
  const alerts = async () => (await s.db.query(`SELECT title, detail FROM monitor_alerts WHERE kind = 'kms_audit' ORDER BY created_at`)).rows;

  // Two signatures asked for and made two days before yesterday: every day matches, each checked once.
  const at = new Date(day(2).getTime() + 3600000);
  await s.db.query(`INSERT INTO key_signatures (signer, digest, purpose, created_at) VALUES ($1, '0x01', 'hl:x:order', $2), ($1, '0x02', 'hl:x:order', $2)`, [agent, at]);
  kmsLog = [sig(k.key_version, at), sig(k.key_version, at)];
  let out = await audit.tick({ now });
  assert.deepEqual(out.map(r => [r.day, r.kms_count, r.logged_count, r.unmatched.length]),
    [3, 2, 1, 0].map(n => [day(n).toISOString().slice(0, 10), n === 2 ? 2 : 0, n === 2 ? 2 : 0, 0]));
  assert.ok(asked.some(r => /methodName="AsymmetricSign"/.test(r.data?.filter || '') && r.data.filter.includes(`resourceName:"${RING}/"`)));
  assert.ok(asked.some(r => /activity.*methodName="CreateImportJob" OR protoPayload.methodName="ImportCryptoKeyVersion"/.test(r.data?.filter || '')));
  assert.deepEqual(await audit.tick({ now }), [], 'each day once');

  // Automatic trading switched off on the worker: the check still runs.
  await s.db.query('DELETE FROM kms_audit_runs');
  const env = require('../src/config/env');
  const was = env.hlAutoEnabled;
  env.hlAutoEnabled = false;
  try { out = await audit.tick({ now }); } finally { env.hlAutoEnabled = was; }
  assert.equal(out.length, 4);

  // A signature asked for at 23:59 and made then counts once: one KMS made at 00:01 the next day that RektBull didn't
  // ask for is found, though RektBull's request sits within 5 minutes of that day too.
  await s.db.query('DELETE FROM kms_audit_runs');
  const late = new Date(day(1).getTime() - 60000); // 23:59, the end of the day two before yesterday
  const early = new Date(day(1).getTime() + 60000); // 00:01, the day before yesterday
  await s.db.query(`INSERT INTO key_signatures (signer, digest, purpose, created_at) VALUES ($1, '0x03', 'hl:x:order', $2)`, [agent, late]);
  kmsLog.push(sig(k.key_version, late), sig(k.key_version, early));
  out = await audit.tick({ now });
  const flagged = out.filter(r => r.unmatched.length);
  assert.deepEqual(flagged.map(r => r.day), [day(1).toISOString().slice(0, 10)], 'the day of the extra signature, and only it');
  assert.deepEqual(flagged[0].unmatched.map(u => [u.kms, u.excess]), [[1, 1]]);
  let a = await alerts();
  assert.equal(a.length, 1);
  assert.match(a[0].title, /more often than RektBull signed/);
  assert.equal(a[0].detail.reasons[0].source, audit.SOURCE);
  assert.ok((await runs()).every(r => r.unmatched.length === 0 || r.notified_at), 'the alert went out');

  // A key on the ring RektBull doesn't know, and a key import: both found.
  await s.db.query('DELETE FROM kms_audit_runs'); await s.db.query('DELETE FROM monitor_alerts');
  kmsLog = kmsLog.slice(0, 3).concat([sig(`${RING}/cryptoKeys/stray/cryptoKeyVersions/1`, at)]);
  imports = [sig(`${RING}/importJobs/j1`, at)];
  out = await audit.tick({ now });
  assert.deepEqual(out.find(r => r.unmatched.length).unmatched.map(u => u.why.slice(0, 12)), ['a key on the', 'a key import']);

  // Two days with signatures RektBull didn't ask for, found in one pass: the owners are told of each day.
  await s.db.query('DELETE FROM kms_audit_runs'); await s.db.query('DELETE FROM monitor_alerts');
  const kept = [kmsLog, imports];
  imports = [];
  kmsLog = kmsLog.slice(0, 3).concat([sig(k.key_version, new Date(day(3).getTime() + 3600000)), sig(k.key_version, new Date(day(0).getTime() + 3600000))]);
  out = await audit.tick({ now });
  assert.deepEqual(out.filter(r => r.unmatched.length).map(r => r.day), [3, 0].map(n => day(n).toISOString().slice(0, 10)));
  a = await alerts();
  assert.equal(a.length, 2, 'one alert per day, not one a day');
  assert.deepEqual(a.map(x => x.detail.reasons[0].text.slice(3, 13)), [3, 0].map(n => day(n).toISOString().slice(0, 10)));
  [kmsLog, imports] = kept;

  // Alerting fails: the day is recorded, and the owners are told on a later pass.
  await s.db.query('DELETE FROM kms_audit_runs'); await s.db.query('DELETE FROM monitor_alerts');
  const owners = require('../src/alerts/owners');
  const alertOwners = owners.alertOwners;
  owners.alertOwners = async () => { throw new Error('connection terminated'); };
  try { await audit.tick({ now }); } finally { owners.alertOwners = alertOwners; }
  assert.equal((await alerts()).length, 0);
  assert.ok((await runs()).some(r => r.unmatched.length && !r.notified_at));
  await audit.tick({ now });
  assert.equal((await alerts()).length, 1);
  assert.ok((await runs()).every(r => r.unmatched.length === 0 || r.notified_at));

  // The alert is stored but queueing it for delivery fails: the next pass queues it, then marks the day told.
  await s.db.query('DELETE FROM kms_audit_runs'); await s.db.query('DELETE FROM monitor_alerts');
  const dispatch = require('../src/alerts/dispatch');
  const enqueue = dispatch.enqueue;
  const queued = [];
  dispatch.enqueue = async () => { throw new Error('connection terminated'); };
  try { await audit.tick({ now }); } finally { dispatch.enqueue = async ids => { queued.push(...ids); return enqueue(ids); }; }
  assert.equal((await alerts()).length, 1, 'stored');
  assert.ok((await runs()).some(r => r.unmatched.length && !r.notified_at), 'not yet told');
  try { await audit.tick({ now }); } finally { dispatch.enqueue = enqueue; }
  const { rows: [stored] } = await s.db.query(`SELECT id FROM monitor_alerts WHERE kind = 'kms_audit'`);
  assert.deepEqual(queued.map(Number), [Number(stored.id)], 'the stored alert, queued');
  assert.ok((await runs()).every(r => r.unmatched.length === 0 || r.notified_at));

  // The log can't be read for a while: the owners are told, nothing after the first unchecked day is recorded, and every
  // day is checked once it can be read again.
  await s.db.query('DELETE FROM kms_audit_runs'); await s.db.query('DELETE FROM monitor_alerts');
  imports = [];
  kmsLog = kmsLog.slice(0, 3);
  fail = 'no metadata server';
  out = await audit.tick({ now });
  assert.deepEqual(out.map(r => r.error), ['no metadata server'], 'stops at the first day');
  assert.equal((await runs()).length, 1);
  assert.match((await alerts())[0].title, /couldn't be checked/);
  fail = null;
  out = await audit.tick({ now: new Date(now.getTime() + 2 * DAY) }); // two days later: the backlog first
  assert.deepEqual(out.map(r => r.day), [4, 3, 2, 1, 0, -1, -2].map(n => day(n).toISOString().slice(0, 10)).slice(1));
  assert.ok((await runs()).every(r => !r.error));

  // A request logged but never signed (its run stopped first) is no credit for a signature KMS makes days later.
  await s.db.query('DELETE FROM kms_audit_runs'); await s.db.query('DELETE FROM monitor_alerts');
  await s.db.query(`INSERT INTO key_signatures (signer, digest, purpose, created_at) VALUES ($1, '0x04', 'hl:x:order', $2)`, [agent, new Date(day(3).getTime() + 7200000)]);
  kmsLog = kmsLog.slice(0, 3).concat([sig(k.key_version, new Date(day(0).getTime() + 3 * 3600000))]);
  out = await audit.tick({ now });
  assert.deepEqual(out.filter(r => r.unmatched.length).map(r => r.day), [day(0).toISOString().slice(0, 10)], 'the later signature is found');
  kmsLog = kmsLog.slice(0, 3);

});

test('each approval pays $3 of Safety Pro AI credits for its own agent key, once, when Hyperliquid accepts it', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const keyFee = require('../src/hyperliquid/keyFee');
  const env = require('../src/config/env');
  assert.equal(env.hlAgentKeyFeeUsd, 3);
  // The page is told what it costs, when, and why, before anything is approved.
  const terms = auto.status().key_fee;
  assert.equal(terms.usd, 3);
  assert.match(terms.paid_with, /Safety Pro AI credits/);
  assert.match(terms.why, /for your account alone/);
  assert.match(terms.why, /Only Hyperliquid/);

  const fresh = async () => {
    const user = ethers.Wallet.createRandom();
    const { rows: [a] } = await s.db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [user.address.toLowerCase()]);
    return { ...a, user };
  };
  const topups = async id => (await s.db.query('SELECT usd, ref FROM ai_topups WHERE account_id = $1 AND kind = \'use\'', [id])).rows;
  const tryGrant = async (a, shown = 3) => {
    const agent = await agentKeyFor(a);
    s.listed.set(a.wallet, [agent]);
    s.roles.set(agent, { role: 'agent', data: { user: a.wallet } });
    return auto.grant(a, await grantBody(a, agent, shown));
  };
  const holds = async id => (await s.db.query('SELECT status FROM hl_key_fee_holds WHERE account_id = $1 ORDER BY created_at', [id])).rows.map(r => r.status);

  // No Safety Pro pass: refused before anything goes to Hyperliquid, and nothing is charged.
  let a = await fresh();
  await assert.rejects(keyFee.check(a.id), err => err.status === 402 && err.code === 'no_ai_credits' && /Safety Pro pass/.test(err.message) && /Why|pays for the key/.test(err.message));
  let n = s.sent.length;
  await assert.rejects(tryGrant(a), err => err.code === 'no_ai_credits');
  assert.equal(s.sent.length, n, 'nothing sent to Hyperliquid');

  // A pass, but only its $2 of AI credit allowance: refused, with what's there.
  await giveAiCredits(s.db, a.id, 0);
  n = s.sent.length;
  await assert.rejects(tryGrant(a), err => err.code === 'no_ai_credits' && /costs \$3 /.test(err.message) && /you have \$2\./.test(err.message));
  assert.equal(s.sent.length, n);
  assert.deepEqual(await topups(a.id), []);

  // Hyperliquid refuses the approval: no grant, and what was held is given back, allowance and top-up.
  await giveAiCredits(s.db, a.id, 5);
  s.refuseApprove = true;
  await assert.rejects(tryGrant(a));
  s.refuseApprove = false;
  assert.deepEqual(await topups(a.id), []);
  assert.equal((await keyFee.credits(a.id)).total_usd, 7);
  assert.deepEqual(await holds(a.id), ['returned']);
  assert.equal((await s.db.query('SELECT count(*)::int AS n FROM hl_auto_grants WHERE account_id = $1', [a.id])).rows[0].n, 0);

  // A page showing another price (loaded before a change, or before the fee): refused, nothing sent or taken.
  n = s.sent.length;
  await assert.rejects(tryGrant(a, 2.5), err => err.status === 409 && err.code === 'fee_changed' && /now costs \$3\b/.test(err.message));
  await assert.rejects(tryGrant(a, null), err => err.code === 'fee_changed');
  assert.equal(s.sent.length, n);
  assert.equal((await keyFee.credits(a.id)).total_usd, 7);

  // Enough: charged once, with the grant, the allowance first, then the top-up.
  const g = await tryGrant(a);
  assert.equal(g.key_fee_usd, 3);
  const { rows: [row] } = await s.db.query('SELECT key_fee_usd, key_fee_paid FROM hl_auto_grants WHERE id = $1', [g.id]);
  assert.equal(Number(row.key_fee_usd), 3);
  assert.deepEqual(row.key_fee_paid, { allowance_usd: 2, topup_usd: 1 });
  assert.deepEqual((await topups(a.id)).map(r => [Number(r.usd), r.ref]), [[-1, `hl_agent_key:${g.id}`]]);
  assert.equal((await keyFee.credits(a.id)).total_usd, 4); // $5 of top-ups less $1; the allowance is used up

  // A new approval (renewing or changing the limits) has its own key, and is charged again. The fee is held before the
  // approval goes out, so an AI run spending the same credits while it's on its way can't leave Hyperliquid's approval
  // without its grant: here one spends what's left meanwhile.
  s.onApprove = async () => { await require('../src/payments/aiTopups').use(a.id, 2, 'ai-run-meanwhile'); };
  const g2 = await tryGrant(a);
  s.onApprove = null;
  assert.equal(g2.key_fee_usd, 3);
  assert.equal((await keyFee.credits(a.id)).total_usd, 0);
  assert.deepEqual(await holds(a.id), ['returned', 'paid', 'paid']);

  // A hold whose grant was never recorded (the service stopped in between) is given back by the trade service's pass.
  await giveAiCredits(s.db, a.id, 50);
  const before = (await keyFee.credits(a.id)).total_usd;
  const lost = await keyFee.hold(a.id, require('crypto').randomUUID(), 3);
  assert.equal((await keyFee.credits(a.id)).total_usd, before - 3);
  await keyFee.releaseStale(); // too recent: kept
  assert.equal((await keyFee.credits(a.id)).total_usd, before - 3);
  await s.db.query(`UPDATE hl_key_fee_holds SET created_at = now() - interval '2 hours' WHERE id = $1`, [lost.id]);
  // While a grant is being recorded with it (its row locked), the sweep skips it rather than waiting.
  const recording = await require('../src/config/db').getPool().connect();
  try {
    await recording.query('BEGIN');
    await recording.query('SELECT 1 FROM hl_key_fee_holds WHERE id = $1 FOR UPDATE', [lost.id]);
    const started = Date.now();
    await keyFee.releaseStale();
    assert.ok(Date.now() - started < 1500, 'the sweep didn\'t wait');
    assert.equal(Number((await keyFee.credits(a.id)).total_usd), before - 3, 'skipped, still held');
  } finally { await recording.query('ROLLBACK'); recording.release(); }
  await keyFee.releaseStale();
  assert.equal((await keyFee.credits(a.id)).total_usd, before);
  assert.equal((await s.db.query('SELECT status FROM hl_key_fee_holds WHERE id = $1', [lost.id])).rows[0].status, 'returned');

  // Giving fees back never holds up the trade service's pass: if it fails, the rest of the pass (here, making the keys
  // accounts asked for) still runs.
  const agentKeys = require('../src/hyperliquid/agentKeys');
  const [realRelease, realProvision] = [keyFee.releaseStale, agentKeys.provision];
  let provisioned = false;
  keyFee.releaseStale = async () => { throw new Error('hl_key_fee_holds is not there'); };
  agentKeys.provision = async (...args) => { provisioned = true; return realProvision(...args); };
  try { await auto.tick(); } finally { keyFee.releaseStale = realRelease; agentKeys.provision = realProvision; }
  assert.ok(provisioned, 'the pass went on');

  // With the fee set to 0, nothing is charged, no pass is needed, and the page shows no fee.
  const was = env.hlAgentKeyFeeUsd;
  env.hlAgentKeyFeeUsd = 0;
  try {
    assert.equal(auto.status().key_fee, null);
    const b = await fresh();
    const g3 = await tryGrant(b, 0);
    assert.equal(g3.key_fee_usd, null);
    assert.deepEqual(await topups(b.id), []);
  } finally { env.hlAgentKeyFeeUsd = was; }
});

test('the daily check runs before any agent key is made, and a day too big to count doesn\'t hold up the rest', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await s.db.query('INSERT INTO accounts (wallet) VALUES ($1)', [OWNER]);
  const now = new Date(new Date().setUTCHours(12, 0, 0, 0)); // midday: in the minutes after midnight yesterday isn't over yet
  const d1 = audit.dayBefore(now);
  const day = n => new Date(d1.from.getTime() - n * DAY);
  const iso = n => day(n).toISOString().slice(0, 10);
  const stray = `${RING}/cryptoKeys/stray/cryptoKeyVersions/1`;
  let pages = {}; // day → how many pages of one signature KMS's log answers with
  let logs = {}; // day → the keys KMS signed with that day, on a day that fits in a page
  audit.setTransportForTests(async req => {
    if (req.url.includes('metadata.google.internal')) return { access_token: 'token' };
    const from = /timestamp>="([^"]+)"/.exec(req.data.filter)[1].slice(0, 10);
    if (!/data_access/.test(req.data.filter)) return { entries: [] };
    if (!pages[from]) return { entries: (logs[from] || []).map(n => ({ protoPayload: { resourceName: n } })) };
    const page = Number(req.data.pageToken || 0);
    return { entries: [{ protoPayload: { resourceName: stray } }], ...(page + 1 < pages[from] ? { nextPageToken: String(page + 1) } : {}) };
  });
  t.after(() => audit.setTransportForTests(null));

  // No agent key yet: yesterday is checked, and a key on the ring RektBull doesn't know is found.
  pages = { [iso(0)]: 1 };
  let out = await audit.tick({ now });
  assert.deepEqual(out.map(r => r.day), [iso(0)]);
  assert.match(out[0].unmatched[0].why, /no record of/);

  // Checked from the first day already checked: the day before yesterday's log can't be counted to the end (more
  // pages than the check reads). It's reported as unmatched, and the days after it are still checked.
  await s.db.query('DELETE FROM kms_audit_runs'); await s.db.query('DELETE FROM monitor_alerts');
  await s.db.query(`INSERT INTO kms_audit_runs (day, kms_count, logged_count) VALUES ($1, 0, 0)`, [day(2)]);
  pages = { [iso(1)]: 60 };
  out = await audit.tick({ now });
  assert.deepEqual(out.map(r => r.day), [iso(1), iso(0)]);
  assert.ok(out.every(r => !r.error));
  assert.ok(out[0].unmatched.some(u => /more than 50000 signatures on the ring that day/.test(u.why)));
  assert.deepEqual((await s.db.query(`SELECT detail FROM monitor_alerts WHERE kind = 'kms_audit'`)).rows.map(r => r.detail.reasons[0].text.slice(3, 13)), [iso(1)]);

  // That day's keys' counts are short, so the next day is counted afresh: the short count doesn't hide a signature
  // RektBull didn't ask for. Here the key's two requests that day, one at 23:58, were signed in the part not read, and
  // KMS signs once more the next day, unasked.
  await s.db.query('DELETE FROM kms_audit_runs'); await s.db.query('DELETE FROM monitor_alerts');
  await s.db.query(`INSERT INTO kms_audit_runs (day, kms_count, logged_count) VALUES ($1, 0, 0)`, [day(2)]);
  const { agent } = await granted(s);
  const { rows: [k] } = await s.db.query('SELECT * FROM hl_agent_keys WHERE address = $1', [agent]);
  await s.db.query('UPDATE hl_agent_keys SET created_at = $2 WHERE id = $1', [k.id, new Date(day(2).getTime() + 3600000)]);
  await s.db.query('DELETE FROM key_signatures WHERE signer = $1', [agent]);
  await s.db.query(`INSERT INTO key_signatures (signer, digest, purpose, created_at) VALUES ($1, '0x01', 'hl:x:order', $2), ($1, '0x02', 'hl:x:order', $3)`,
    [agent, new Date(day(1).getTime() + 12 * 3600000), new Date(day(0).getTime() - 120000)]);
  pages = { [iso(1)]: 60 };
  logs = { [iso(0)]: [k.key_version] };
  out = await audit.tick({ now });
  assert.deepEqual(out.map(r => r.day), [iso(1), iso(0)]);
  const found = out[1].unmatched.find(u => u.key_version === k.key_version);
  assert.ok(found, 'the unasked signature is found');
  assert.equal(found.excess, 1);
  assert.match(found.why, new RegExp(`counted afresh after ${iso(1)}`));
  // And the day after that counts on from it as usual: nothing new, nothing reported.
  logs = {};
  out = await audit.tick({ now: new Date(now.getTime() + DAY) });
  assert.deepEqual(out.map(r => [r.day, r.unmatched.length]), [[audit.dayBefore(new Date(now.getTime() + DAY)).day, 0]]);

  // A day only too big to count shows nothing unasked: the owners are told to look, not to stop all signing.
  await s.db.query('DELETE FROM monitor_alerts');
  await s.db.query(`INSERT INTO kms_audit_runs (day, kms_count, logged_count, kms_by_key, unmatched) VALUES ($1, 1, 0, $2, $3)`,
    [day(3), JSON.stringify({ [k.key_version]: 1 }), JSON.stringify([{ key_version: RING, truncated: 'signatures', kms: 50000, logged: 0, why: 'more than 50000 signatures on the ring that day' }])]);
  await audit.tick({ now: new Date(now.getTime() + DAY) });
  const [told] = (await s.db.query(`SELECT title, detail FROM monitor_alerts WHERE kind = 'kms_audit'`)).rows;
  assert.match(JSON.stringify(told), /couldn't count all of a day/);
  assert.doesNotMatch(JSON.stringify(told), /Remove the trade service/);
});
