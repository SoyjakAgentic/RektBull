/**
 * Hyperliquid automatic trading's off-chain limits (audit B, findings 2, 3, 4 and 9, and the agent check), against
 * Postgres (TEST_DATABASE_URL) and a stand-in Hyperliquid:
 *   - concurrent queues can't together pass the 24-hour limit (a lock per account, and a re-check at send);
 *   - an order whose answer is lost is 'unknown', counted at its full amount, then read back by its client id;
 *   - nothing is signed for an account whose own list of agents doesn't hold RektBull's (the grant ends), nor with a key
 *     the signing service has shredded (the grant ends);
 *   - a copy's close closes only what the copy filled, and nothing once its own stop-loss closed it;
 *   - stopping a follow cancels the opens it queued;
 *   - an open that filled without its stop-loss and take-profit gets them placed by the next passes (read back by client
 *     id first, never sent twice; not while the position is gone or the price has passed the trigger; not held up by
 *     RektBull's pause).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
const { fakeKms, agentKeyFor, RING, WRAP_KEY } = require('./helpers/fakeKms');
Object.assign(process.env, {
  HL_WEIGHT_PER_MINUTE: '100000', // many reads in a few seconds: Hyperliquid's own limit isn't what's tested here
  JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', PUBLIC_URL: 'https://rektbull.test', DATABASE_URL: DB || '',
  HL_ENABLED: 'true', HL_NETWORK: 'testnet', HL_AUTO_ENABLED: 'true', KMS_HL_AGENT_KEY_RING: RING, KMS_AGENT_WRAP_KEY: WRAP_KEY, HL_COPY_ENABLED: 'true',
  HL_BUILDER_ADDRESS: '0x' + 'b1'.repeat(20), HL_BUILDER_FEE_TENTHS_BPS: '10',
});
const H = require('../public/hl-core.js');
const hl = require('../src/providers/hyperliquid');
const auto = require('../src/hyperliquid/auto');
const copy = require('../src/hyperliquid/copy');
const agentKeys = require('../src/hyperliquid/agentKeys');
const hlSigner = require('./helpers/hlSigner');

const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'hyperliquid', `${name}.json`), 'utf8'));
const DAY = 86400000;
const LIMITS = { max_trade_usd: 500, max_day_usd: 800, max_leverage: 5, markets: null };
const pos = (coin, szi, entryPx, pnl = '50') => ({ type: 'oneWay', position: { coin, szi: String(szi), entryPx: String(entryPx), positionValue: String(Math.abs(szi * entryPx)), unrealizedPnl: pnl, liquidationPx: null, marginUsed: '1', leverage: { type: 'isolated', value: 2 }, maxLeverage: 40, cumFunding: { sinceOpen: '0' } } });

/** A fresh database, an account with a grant, and a stand-in Hyperliquid the test steers through `hl`. */
async function setup(t) {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  require('../src/admin/settings').reset();
  for (const v of ['hyperliquid', 'hyperliquid_auto']) await require('../src/compliance/regions').set(v, [], { wallet: '0xtest', reason: 'tests run from no country' });
  const user = ethers.Wallet.createRandom();
  const wallet = user.address.toLowerCase();
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [wallet]);
  const s = {
    db, acct, wallet, sent: [], lost: [], loseTriggers: 0, held: { [wallet]: [] }, agentListed: true, slowReads: 0, orderStatus: () => ({ status: 'unknownOid' }), fills: [],
    onOrder: o => ({ filled: { totalSz: o.s, avgPx: o.p, oid: 1 } }),
    cloids: new Map(), // Hyperliquid's order id -> the client id it was placed with (orderStatus shows it)
  };
  hl._reset();
  auto._resetNonce();
  await hlSigner.freshLedger(t); // the signing service's own records
  t.after(hlSigner.outsidePrices(() => fixture('metaAndAssetCtxs')));
  hl.setTransport(async (p, body) => {
    if (p === '/exchange') {
      // A stop-loss or take-profit whose answer is lost on the way back (Hyperliquid may or may not have it).
      if (s.loseTriggers && body.action.type === 'order' && body.action.orders.some(o => o.t.trigger)) {
        s.loseTriggers -= 1;
        s.lost.push(body);
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      }
      s.sent.push(body);
      if (body.action.type === 'order') {
        const statuses = body.action.orders.map(o => s.onOrder(o));
        statuses.forEach((st, i) => { const oid = st?.resting?.oid ?? st?.filled?.oid; if (oid !== undefined && body.action.orders[i].c) s.cloids.set(oid, body.action.orders[i].c); });
        return { status: 'ok', response: { type: 'order', data: { statuses } } };
      }
      if (body.action.type === 'cancel') return { status: 'ok', response: { type: 'cancel', data: { statuses: body.action.cancels.map(() => 'success') } } };
      return { status: 'ok', response: { type: 'default' } };
    }
    if (body.type === 'metaAndAssetCtxs' && s.slowReads) await new Promise(r => setTimeout(r, s.slowReads)); // a real network read takes a moment
    if (body.type === 'orderStatus') {
      // As Hyperliquid: an order placed with a client id shows it.
      const r = s.orderStatus(body);
      const c = typeof body.oid === 'number' ? s.cloids.get(body.oid) : body.oid;
      return r?.order?.order && !('cloid' in r.order.order) && c ? { ...r, order: { ...r.order, order: { ...r.order.order, cloid: c } } } : r;
    }
    if (body.type === 'userFills' || body.type === 'userFillsByTime') return typeof s.fills === 'function' ? s.fills() : s.fills;
    if (body.type === 'clearinghouseState' && s.onAccountRead) { // something happening while an order is being checked
      const f = s.onAccountRead;
      s.onAccountRead = null;
      await f();
    }
    if (body.type === 'clearinghouseState') return { marginSummary: { accountValue: '100000', totalMarginUsed: '0', totalNtlPos: '0' }, withdrawable: '100000', assetPositions: s.held[body.user] || [], time: Date.now() };
    const v = {
      metaAndAssetCtxs: fixture('metaAndAssetCtxs'), frontendOpenOrders: [], maxBuilderFee: 100,
      extraAgents: s.agentListed ? [{ name: auto.AGENT_NAME, address: s.agent, validUntil: Date.now() + DAY }] : [],
      userRole: s.agentListed && body.user === s.agent ? { role: 'agent', data: { user: wallet } } : { role: 'missing' },
    }[body.type];
    return v !== undefined ? v : hlSigner.answer(body, fixture('metaAndAssetCtxs'), { bookUsd: s.bookUsd });
  });
  s.kms = fakeKms();
  agentKeys.setClientForTests(s.kms);
  t.after(() => agentKeys.setClientForTests(null));
  s.agent = await agentKeyFor(acct); // the account's own agent key, made in (a stand-in for) KMS
  const until = Date.now() + 20 * DAY;
  const action = H.approveAgentAction({ mainnet: false, signatureChainId: 42161, agentAddress: s.agent, name: auto.AGENT_NAME, validUntilMs: until, nonce: Date.now() });
  const td = H.userTypedData(action);
  const terms = await hlSigner.signedTerms(user, { agent: s.agent, validUntil: until, limits: LIMITS });
  s.grant = await auto.grant(acct, { approval: { action, nonce: action.nonce, signature: H.wireSignature(await user.signTypedData(td.domain, td.types, td.message)) }, terms });
  assert.equal(s.grant.terms_delivered, true, s.grant.terms_error);
  return s;
}
const orders = s => s.sent.filter(b => b.action.type === 'order');

test.after(() => DB && require('../src/config/db').getPool().end());

test('concurrent queues can\'t together pass the 24-hour limit', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  s.slowReads = 30;
  // Three $500 opens at once (copy trading, Telegram, the API), against $800 a day: only one gets in.
  const out = await Promise.allSettled([1, 2, 3].map(() => auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 500, leverage: 2 })));
  assert.deepEqual(out.map(r => r.status).sort(), ['fulfilled', 'rejected', 'rejected']);
  assert.ok(out.filter(r => r.status === 'rejected').every(r => r.reason.code === 'over_day_limit'));
  await auto.tick();
  const { rows: [{ used }] } = await s.db.query(`SELECT SUM(filled_usd)::float AS used FROM hl_auto_intents WHERE status = 'done'`);
  assert.ok(used <= LIMITS.max_day_usd, `opened $${used}`);

  // Queued past the check another way (an intent written before this fix): the re-check at send refuses it.
  const { rows: [g] } = await s.db.query('SELECT * FROM hl_auto_grants WHERE account_id = $1', [s.acct.id]);
  await s.db.query(`INSERT INTO hl_auto_intents (id, account_id, grant_id, coin, side, size_usd, leverage, source) VALUES (gen_random_uuid(), $1, $2, 'BTC', 'long', 500, 2, 'user')`, [s.acct.id, g.id]);
  const n = orders(s).length;
  await auto.tick();
  assert.equal(orders(s).length, n, 'not sent');
  const { rows: [last] } = await s.db.query(`SELECT * FROM hl_auto_intents ORDER BY created_at DESC LIMIT 1`);
  assert.equal(last.status, 'failed'); assert.match(last.error, /over your \$800 a day/);
});

test('an order whose answer is lost is unknown, counted in full, then read back by its client id', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  // Hyperliquid fills it, but the answer never comes back.
  s.onOrder = () => { throw Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ECONNABORTED' }); };
  const i = await auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 500, leverage: 2 });
  await auto.tick();
  let { rows: [r] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [i.id]);
  assert.equal(r.status, 'unknown'); assert.match(r.error, /may have filled/);
  const entry = orders(s).at(-1).action.orders[0];
  assert.equal(entry.c, auto.cloidOf(i), 'sent with the client id it is looked up by');
  // Counted at its full $500: the next $500 is over the $800 day.
  await assert.rejects(auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 500, leverage: 2 }), err => err.code === 'over_day_limit');

  // Read back: Hyperliquid shows it filled. Until its fills are there too, it stays unknown and counted in full.
  s.orderStatus = b => (b.oid === auto.cloidOf(i) ? { status: 'order', order: { status: 'filled', order: { oid: 77, origSz: entry.s, sz: '0', limitPx: entry.p } } } : { status: 'unknownOid' });
  await s.db.query(`UPDATE hl_auto_intents SET finished_at = now() - interval '5 minutes' WHERE id = $1`, [i.id]);
  await auto.reconcile();
  ({ rows: [r] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [i.id]));
  assert.equal(r.status, 'unknown', 'not settled from its limit price alone');
  // Its fills: what it paid, not its limit (a sale can fill above its limit, so the limit would undercount it).
  const half = Number(entry.s) / 2;
  s.fills = [{ oid: 77, sz: String(half), px: '65000' }, { oid: 77, sz: String(Number(entry.s) - half), px: '65100' }, { oid: 5, sz: '9', px: '1' }];
  await auto.reconcile();
  ({ rows: [r] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [i.id]));
  assert.equal(r.status, 'done');
  assert.equal(Number(r.filled_usd), Math.round((half * 65000 + (Number(entry.s) - half) * 65100) * 100) / 100, 'counted at what it filled at');
  assert.equal(r.result.at(-1).avg_px, (half * 65000 + (Number(entry.s) - half) * 65100) / Number(entry.s));
  assert.equal(r.result.at(-1).oid, 77, 'its order id kept: a copy\'s own close is told apart from other fills by it');

  // One Hyperliquid never saw (its expiresAfter long past) was never placed: it stops counting.
  const j = await s.db.query(`INSERT INTO hl_auto_intents (id, account_id, grant_id, coin, side, size_usd, leverage, source, status, finished_at)
    VALUES (gen_random_uuid(), $1, $2, 'ETH', 'long', 200, 2, 'user', 'unknown', now() - interval '5 minutes') RETURNING id`, [s.acct.id, s.grant.id]);
  await auto.reconcile();
  ({ rows: [r] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [j.rows[0].id]));
  assert.equal(r.status, 'failed'); assert.match(r.error, /never placed/);

  // A rate limit sent nothing: that one is a plain failure.
  s.onOrder = () => { throw Object.assign(new Error('429'), { response: { status: 429 } }); };
  await s.db.query(`UPDATE hl_auto_intents SET created_at = now() - interval '2 days'`);
  const k = await auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 100, leverage: 2 });
  await auto.tick();
  ({ rows: [r] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [k.id]));
  assert.equal(r.status, 'failed');
});

test('an order Hyperliquid answered but RektBull couldn\'t record is unknown, not failed; waiting closes don\'t hold up the queue', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  // Hyperliquid fills it and answers, but the database write that records it fails.
  const i = await auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 100, leverage: 2 });
  const tx = s.db.tx;
  s.db.tx = async () => { throw new Error('connection terminated'); };
  try { await auto.tick(); } finally { s.db.tx = tx; }
  const { rows: [r] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [i.id]);
  assert.equal(r.status, 'unknown', 'read back from Hyperliquid, never taken as not sent');
  assert.match(r.error, /couldn't be recorded/);

  // Ten queued closes that have waited (tried_at) come after an order never tried: it goes out in the same pass.
  await s.db.query(`UPDATE hl_auto_intents SET created_at = now() - interval '2 days'`);
  for (let k = 0; k < 10; k++) {
    await s.db.query(`INSERT INTO hl_auto_intents (id, account_id, grant_id, coin, side, size_usd, leverage, source, status, created_at, tried_at)
      VALUES (gen_random_uuid(), $1, $2, 'SOL', 'close', 0, 1, 'agent', 'queued', now() - interval '1 minute', now()) RETURNING id`, [s.acct.id, s.grant.id]);
  }
  const fresh = await auto.queue(s.acct, { coin: 'ETH', side: 'long', size_usd: 100, leverage: 2 });
  await auto.tick();
  const { rows: [f] } = await s.db.query('SELECT status FROM hl_auto_intents WHERE id = $1', [fresh.id]);
  assert.equal(f.status, 'done', 'not held behind the waiting closes');
});

test('nothing is signed for an account whose own agents don\'t include RektBull\'s: the grant ends', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const a = await auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 100, leverage: 2 });
  const b = await auto.queue(s.acct, { coin: 'ETH', side: 'long', size_usd: 100, leverage: 2 });
  s.agentListed = false; // the user replaced it on Hyperliquid, or it was pruned
  const n = s.sent.length; // the user's approveAgent, relayed when granting
  await auto.tick();
  assert.equal(s.sent.length, n, 'nothing signed or sent');
  const { rows } = await s.db.query('SELECT id, status, error FROM hl_auto_intents ORDER BY created_at');
  assert.equal(rows.find(r => r.id === a.id).status, 'failed');
  assert.match(rows.find(r => r.id === a.id).error, /no longer approved on your Hyperliquid account/);
  assert.equal(rows.find(r => r.id === b.id).status, 'cancelled');
  const { rows: [g] } = await s.db.query('SELECT status FROM hl_auto_grants WHERE id = $1', [s.grant.id]);
  assert.equal(g.status, 'revoked');
  await assert.rejects(auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 100, leverage: 2 }), err => err.code === 'no_grant');
  // The next pass shreds the ended grant's key: it can sign nothing again.
  await auto.tick();
  assert.ok(await s.kms.ended(s.agent));
});

test('a key the signing service has shredded signs nothing, and the grant ends', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const { rows: [k] } = await s.db.query('SELECT key_id, account_id, storage FROM hl_agent_keys WHERE address = $1', [s.agent]);
  assert.equal(k.storage, 'envelope');
  // The owner shreds this one account's key in the signing service's records (docs/HYPERLIQUID.md, "If a key may be misused").
  await require('../src/signer/keystore').shred({ venue: 'hyperliquid', key_id: k.key_id, account_id: String(k.account_id), reason: 'the owner' });
  const a = await auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 100, leverage: 2 });
  const n = s.sent.length;
  await auto.tick();
  assert.equal(s.sent.length, n, 'nothing signed or sent');
  const { rows: [i] } = await s.db.query('SELECT status, error FROM hl_auto_intents WHERE id = $1', [a.id]);
  assert.equal(i.status, 'failed');
  assert.match(i.error, /shredded/);
  const { rows: [g] } = await s.db.query('SELECT status FROM hl_auto_grants WHERE id = $1', [s.grant.id]);
  assert.equal(g.status, 'revoked', 'the grant ends with its key: a key is never made again under the same id');
  await auto.tick();
  const { rows: [after] } = await s.db.query('SELECT disabled_at FROM hl_agent_keys WHERE address = $1', [s.agent]);
  assert.ok(after.disabled_at, 'retired: shredding twice is fine');
});

test('a copy\'s close closes only what the copy filled; stopping a follow cancels its queued opens', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const leader = ethers.Wallet.createRandom().address.toLowerCase();
  s.held[leader] = [];
  s.onOrder = o => {
    if (o.t.trigger) return { resting: { oid: 2 } };
    return { filled: { totalSz: o.s, avgPx: o.p, oid: 1 } };
  };
  const f = await copy.follow(s.acct, { leader, trade_usd: 100, max_leverage: 2, stop_loss_pct: 5 });

  // 1. The copy opens; its stop-loss later closes it; the user opens 0.5 BTC of their own; the trader closes: nothing sent.
  s.held[leader] = [pos('BTC', 1, 65400)];
  await copy.watch(leader); await auto.tick();
  const copied = Number(orders(s).find(b => !b.action.orders[0].r && !b.action.orders[0].t.trigger).action.orders[0].s);
  s.orderStatus = b => (b.oid === 2 ? { status: 'order', order: { status: 'filled', order: { origSz: String(copied), sz: '0', limitPx: '62000' } } } : { status: 'unknownOid' });
  s.held[s.wallet] = [pos('BTC', 0.5, 65400)];
  s.held[leader] = [];
  let n = s.sent.length;
  await copy.watch(leader); await auto.tick();
  assert.equal(s.sent.slice(n).length, 0, 'the user\'s own 0.5 BTC isn\'t touched');
  let { rows: [last] } = await s.db.query(`SELECT * FROM hl_auto_intents ORDER BY created_at DESC LIMIT 1`);
  assert.equal(last.side, 'close'); assert.equal(last.status, 'failed'); assert.match(last.error, /already closed by its own stop-loss/);

  // 2. A live copy the user added to: the trader's close closes only the copy's part, at RektBull's decided fee.
  s.orderStatus = () => ({ status: 'order', order: { status: 'open', order: { origSz: '1', sz: '1', limitPx: '62000' } } }); // its stop still waits
  s.held[s.wallet] = [];
  s.held[leader] = [pos('ETH', 2, 1832)];
  await copy.watch(leader); await auto.tick();
  const ethCopy = Number(orders(s).filter(b => !b.action.orders[0].r && !b.action.orders[0].t.trigger).at(-1).action.orders[0].s);
  s.held[s.wallet] = [pos('ETH', ethCopy + 5, 1832)]; // the user bought 5 ETH more themselves
  s.held[leader] = [];
  n = s.sent.length;
  await copy.watch(leader); await auto.tick();
  const closes = s.sent.slice(n).filter(b => b.action.type === 'order' && b.action.orders[0].r);
  assert.equal(closes.length, 1);
  assert.equal(Number(closes[0].action.orders[0].s), ethCopy, 'only what copying bought');
  // Then the copy's own stop-loss is cancelled, after the close: left resting, it could close the user's own 5 ETH.
  const after = s.sent.slice(n);
  const cancels = after.filter(b => b.action.type === 'cancel');
  assert.equal(cancels.length, 1);
  assert.deepEqual(cancels[0].action.cancels.map(c => c.o), [2]);
  assert.ok(after.indexOf(cancels[0]) > after.indexOf(closes[0]), 'cancelled only once the copy is closed');
  ({ rows: [last] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'close' ORDER BY created_at DESC LIMIT 1`));
  assert.equal(last.status, 'done'); assert.equal(last.error, null);

  // 2c. A copy's close whose answer was lost, read back as filled: the copy's stop-loss is cancelled then, even when
  // Hyperliquid can't say whether it still rests (an unreadable one is taken as resting).
  const resting = () => ({ status: 'order', order: { status: 'open', order: { origSz: '1', sz: '1', limitPx: '62000' } } });
  s.orderStatus = resting;
  s.held[s.wallet] = [];
  s.held[leader] = [pos('ETH', 2, 1832)];
  await copy.watch(leader); await auto.tick();
  const eth2 = Number(orders(s).filter(b => !b.action.orders[0].r && !b.action.orders[0].t.trigger).at(-1).action.orders[0].s);
  s.held[s.wallet] = [pos('ETH', eth2 + 5, 1832)];
  s.held[leader] = [];
  const keep = s.onOrder;
  s.onOrder = o => { if (o.r && !o.t.trigger) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); return keep(o); };
  await copy.watch(leader); await auto.tick();
  s.onOrder = keep;
  let { rows: [lc] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'close' ORDER BY created_at DESC LIMIT 1`);
  assert.equal(lc.status, 'unknown');
  let unreadable = 1; // the trade service's read of the stop-loss fails; the signing service's own read (it checks the
  // order is one it signed before it signs the cancel) goes through
  s.orderStatus = b => {
    if (b.oid === auto.cloidOf(lc)) return { status: 'order', order: { status: 'filled', order: { oid: 99, origSz: String(eth2), sz: '0', limitPx: '1800' } } };
    if (b.oid === 2 && unreadable-- > 0) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    return resting();
  };
  s.fills = [{ oid: 99, sz: String(eth2), px: '1832' }];
  await s.db.query(`UPDATE hl_auto_intents SET finished_at = now() - interval '5 minutes' WHERE id = $1`, [lc.id]);
  n = s.sent.length;
  await auto.reconcile();
  const readBack = s.sent.slice(n).filter(b => b.action.type === 'cancel');
  assert.equal(readBack.length, 1, 'cancelled once the close is read back as filled');
  assert.deepEqual(readBack[0].action.cancels.map(c => c.o), [2]);
  ({ rows: [lc] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [lc.id]));
  assert.equal(lc.status, 'done'); assert.ok(lc.result.some(x => x.cancelled?.includes(2)));
  assert.equal(lc.exits_missing_since, null, 'the cleanup recorded with the close is done: nothing left for the next passes');
  assert.ok(lc.result.some(x => x.close_cleanup) && lc.result.some(x => x.rechecked));

  // 2b. A copy whose answer was lost: its close is sized from what Hyperliquid says it filled, not what it asked for.
  s.orderStatus = () => ({ status: 'unknownOid' });
  s.held[s.wallet] = [];
  s.held[leader] = [pos('ETH', 2, 1832)];
  const onOrder = s.onOrder;
  s.onOrder = o => { if (!o.r && !o.t.trigger) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); return onOrder(o); };
  await copy.watch(leader); await auto.tick();
  s.onOrder = onOrder;
  const { rows: [lost] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'long' AND coin = 'ETH' ORDER BY created_at DESC LIMIT 1`);
  assert.equal(lost.status, 'unknown');
  s.held[s.wallet] = [pos('ETH', 5.01, 1832)]; // it filled only 0.01 ETH; the user holds 5 ETH of their own
  s.held[leader] = [];
  // Hyperliquid can't be read at all: nothing is closed, and the close waits in the queue rather than failing.
  s.orderStatus = () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); };
  n = s.sent.length;
  await copy.watch(leader); await auto.tick();
  assert.equal(s.sent.slice(n).filter(b => b.action.type === 'order').length, 0);
  ({ rows: [last] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'close' ORDER BY created_at DESC LIMIT 1`));
  assert.equal(last.status, 'queued'); assert.match(last.error, /Waiting: what the copy filled couldn't be read from Hyperliquid/);
  assert.ok(last.tried_at, 'put behind orders not yet tried');
  // Then Hyperliquid doesn't show it yet, moments after it was signed: still nothing is closed, and the close waits.
  s.orderStatus = () => ({ status: 'unknownOid' });
  n = s.sent.length;
  await auto.tick();
  assert.equal(s.sent.slice(n).filter(b => b.action.type === 'order').length, 0, 'not sized from what it asked for');
  ({ rows: [last] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'close' ORDER BY created_at DESC LIMIT 1`));
  assert.equal(last.status, 'queued'); assert.match(last.error, /Waiting: what the copy filled can't be read from Hyperliquid yet/);
  // Read back on the next pass: it filled 0.01 ETH, so the same close goes out for 0.01 ETH.
  s.orderStatus = b => (b.oid === auto.cloidOf(lost) ? { status: 'order', order: { status: 'filled', order: { oid: 88, origSz: '0.05', sz: '0.04', limitPx: '1850' } } } : { status: 'unknownOid' });
  s.fills = [{ oid: 88, sz: '0.01', px: '1832' }];
  n = s.sent.length;
  await auto.tick();
  const lostClose = s.sent.slice(n).filter(b => b.action.type === 'order');
  assert.equal(lostClose.length, 1);
  assert.equal(Number(lostClose[0].action.orders[0].s), 0.01, 'only what the copy filled');
  ({ rows: [last] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [last.id]));
  assert.equal(last.status, 'done'); assert.equal(last.error, null);
  // One that can't be read for half an hour is left to the user.
  const { rows: [old] } = await s.db.query(`INSERT INTO hl_auto_intents (id, account_id, grant_id, coin, side, size_usd, leverage, source, status, close_of, created_at, error)
    VALUES (gen_random_uuid(), $1, $2, 'ETH', 'close', 0, 1, 'agent', 'queued', $3, now() - interval '31 minutes', 'Waiting: x.') RETURNING id`, [s.acct.id, s.grant.id, lost.id]);
  await auto.tick();
  ({ rows: [last] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [old.id]));
  assert.equal(last.status, 'failed'); assert.match(last.error, /couldn't be closed within 30 minutes/);

  // 2d. A close that takes only part of the copy: its stop-loss stays, and the rest is closed next.
  s.orderStatus = resting;
  s.held[s.wallet] = [];
  s.held[leader] = [pos('ETH', 2, 1832)];
  await copy.watch(leader); await auto.tick();
  const eth3 = Number(orders(s).filter(b => !b.action.orders[0].r && !b.action.orders[0].t.trigger).at(-1).action.orders[0].s);
  s.held[s.wallet] = [pos('ETH', eth3 + 5, 1832)];
  s.held[leader] = [];
  let half = true;
  s.onOrder = o => {
    if (o.r && !o.t.trigger && half) { half = false; return { filled: { totalSz: String(Math.round(Number(o.s) / 2 * 1e4) / 1e4), avgPx: o.p, oid: 1 } }; }
    return keep(o);
  };
  n = s.sent.length;
  await copy.watch(leader); await auto.tick();
  let part = s.sent.slice(n);
  const first = part.filter(b => b.action.type === 'order' && b.action.orders[0].r && !b.action.orders[0].t.trigger);
  assert.equal(first.length, 1); assert.equal(Number(first[0].action.orders[0].s), eth3);
  assert.equal(part.filter(b => b.action.type === 'cancel').length, 0, 'its stop-loss stays while part of the copy is open');
  const { rows: closesNow } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'close' AND coin = 'ETH' ORDER BY created_at DESC LIMIT 2`);
  assert.equal(closesNow[1].status, 'done'); assert.match(closesNow[1].error, /the rest is being closed next/);
  assert.equal(closesNow[0].status, 'queued'); assert.equal(closesNow[0].close_of, closesNow[1].close_of);
  n = s.sent.length;
  await auto.tick();
  part = s.sent.slice(n);
  const rest = part.filter(b => b.action.type === 'order' && b.action.orders[0].r);
  assert.equal(rest.length, 1);
  assert.ok(Math.abs(Number(rest[0].action.orders[0].s) - (eth3 - Math.round(eth3 / 2 * 1e4) / 1e4)) < 1e-9, 'only what is left of the copy');
  assert.equal(part.filter(b => b.action.type === 'cancel').length, 1, 'its stop-loss cancelled once all of it is closed');
  s.onOrder = keep;

  // 2e. A lost close read back as filled once the account no longer lists the agent: no cancel is signed, and the
  // user is told to cancel the copy's stop-loss themselves.
  s.orderStatus = resting;
  s.held[s.wallet] = [];
  s.held[leader] = [pos('ETH', 2, 1832)];
  await copy.watch(leader); await auto.tick();
  const eth4 = Number(orders(s).filter(b => !b.action.orders[0].r && !b.action.orders[0].t.trigger).at(-1).action.orders[0].s);
  s.held[s.wallet] = [pos('ETH', eth4 + 5, 1832)];
  s.held[leader] = [];
  s.onOrder = o => { if (o.r && !o.t.trigger) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); return keep(o); };
  await copy.watch(leader); await auto.tick();
  s.onOrder = keep;
  ({ rows: [lc] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'close' ORDER BY created_at DESC LIMIT 1`));
  assert.equal(lc.status, 'unknown');
  s.orderStatus = b => (b.oid === auto.cloidOf(lc) ? { status: 'order', order: { status: 'filled', order: { oid: 98, origSz: String(eth4), sz: '0', limitPx: '1800' } } } : resting());
  s.fills = [{ oid: 98, sz: String(eth4), px: '1832' }];
  await s.db.query(`UPDATE hl_auto_intents SET finished_at = now() - interval '5 minutes' WHERE id = $1`, [lc.id]);
  s.agentListed = false;
  n = s.sent.length;
  await auto.reconcile();
  s.agentListed = true;
  assert.equal(s.sent.slice(n).length, 0, 'nothing signed without the agent');
  ({ rows: [lc] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [lc.id]));
  assert.equal(lc.status, 'done'); assert.match(lc.error, /couldn't be cancelled: cancel it on the Perps page/);
  // The agent is gone, so the grant ends, as it would before an order.
  ({ rows: [last] } = await s.db.query('SELECT status FROM hl_auto_grants WHERE id = $1', [s.grant.id]));
  assert.equal(last.status, 'revoked');
  // (The rest of this test needs a live grant again; nothing below signs.)
  await s.db.query(`UPDATE hl_auto_grants SET status = 'active', ended_at = NULL WHERE id = $1`, [s.grant.id]);

  // 3. Stopping the follow cancels an open it queued and hasn't sent.
  s.held[leader] = [pos('SOL', 10, 71.9)];
  await copy.watch(leader);
  const { rows: [queued] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE status = 'queued'`);
  assert.equal(queued.coin, 'SOL');
  await copy.stop(s.acct, f.follow.id);
  ({ rows: [last] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [queued.id]));
  assert.equal(last.status, 'cancelled'); assert.match(last.error, /stopped copying/);
});

test('a copy whose result couldn\'t be recorded keeps its stop-loss: its close counts the fill once, then cancels it', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const leader = ethers.Wallet.createRandom().address.toLowerCase();
  s.held[leader] = [];
  s.onOrder = o => (o.t.trigger ? { resting: { oid: 2 } } : { filled: { totalSz: o.s, avgPx: o.p, oid: 77 } });
  await copy.follow(s.acct, { leader, trade_usd: 100, max_leverage: 2, stop_loss_pct: 5 });
  // The copy opens and its stop-loss is placed, but the database write that records them fails.
  s.held[leader] = [pos('ETH', 2, 1832)];
  await copy.watch(leader);
  const tx = s.db.tx;
  s.db.tx = async () => { throw new Error('connection terminated'); };
  try { await auto.tick(); } finally { s.db.tx = tx; }
  const { rows: [open] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'long' AND coin = 'ETH'`);
  assert.equal(open.status, 'unknown');
  assert.deepEqual(open.result.map(x => x.oid), [2], 'its stop-loss is kept; its main answer isn\'t, so it\'s never counted twice');
  const copied = Number(orders(s).find(b => !b.action.orders[0].r && !b.action.orders[0].t.trigger).action.orders[0].s);

  // The trader closes; the user holds 5 ETH of their own too. The copy is read back from Hyperliquid, closed, and its
  // stop-loss cancelled: left resting, it could close the user's own ETH.
  s.orderStatus = b => (b.oid === auto.cloidOf(open)
    ? { status: 'order', order: { status: 'filled', order: { oid: 77, origSz: String(copied), sz: '0', limitPx: '1850' } } }
    : { status: 'order', order: { status: 'open', order: { origSz: String(copied), sz: String(copied), limitPx: '1700' } } });
  s.held[s.wallet] = [pos('ETH', copied + 5, 1832)];
  s.held[leader] = [];
  // First the copy's fills can't be read: nothing is closed, and the close waits in the queue.
  s.fills = () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); };
  let n = s.sent.length;
  await copy.watch(leader); await auto.tick();
  assert.equal(s.sent.slice(n).length, 0);
  const { rows: [waiting] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'close'`);
  assert.equal(waiting.status, 'queued'); assert.ok(waiting.tried_at);
  s.fills = [{ oid: 77, sz: String(copied), px: '1832' }];
  n = s.sent.length;
  await auto.tick();
  const after = s.sent.slice(n);
  const closes = after.filter(b => b.action.type === 'order' && b.action.orders[0].r);
  assert.equal(closes.length, 1);
  assert.equal(Number(closes[0].action.orders[0].s), copied, 'what the copy filled, counted once');
  const cancels = after.filter(b => b.action.type === 'cancel');
  assert.equal(cancels.length, 1);
  assert.deepEqual(cancels[0].action.cancels.map(c => c.o), [2]);
  const { rows: [o2] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [open.id]);
  assert.equal(o2.status, 'done');
  assert.doesNotMatch(o2.error, /weren't placed/, 'its stop-loss was placed, and the user isn\'t told otherwise');
});

/** A copy whose close, its answer lost, is read back as filled in full, and the service stops before its stop-loss is cancelled. */
async function readBackThenStop(t) {
  const s = await setup(t);
  const leader = ethers.Wallet.createRandom().address.toLowerCase();
  s.held[leader] = [];
  s.onOrder = o => (o.t.trigger ? { resting: { oid: 2 } } : { filled: { totalSz: o.s, avgPx: o.p, oid: 77 } });
  await copy.follow(s.acct, { leader, trade_usd: 100, max_leverage: 2, stop_loss_pct: 5 });
  s.held[leader] = [pos('ETH', 2, 1832)];
  await copy.watch(leader); await auto.tick();
  const { rows: [open] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'long' AND coin = 'ETH'`);
  assert.equal(open.status, 'done'); assert.deepEqual(open.result.filter(x => x.exit && x.oid).map(x => x.oid), [2]);
  const copied = Number(orders(s).find(b => !b.action.orders[0].r && !b.action.orders[0].t.trigger).action.orders[0].s);
  // The trader closes; the user holds 5 ETH of their own too. The copy's close is sent, and its answer lost.
  s.held[s.wallet] = [pos('ETH', copied + 5, 1832)];
  s.held[leader] = [];
  s.fills = [{ oid: 77, sz: String(copied), px: '1832' }];
  const keep = s.onOrder;
  s.onOrder = o => { if (o.r && !o.t.trigger) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); return keep(o); };
  await copy.watch(leader); await auto.tick();
  s.onOrder = keep;
  let { rows: [lc] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'close'`);
  assert.equal(lc.status, 'unknown');
  // Read back as filled in full, but the service stops right after recording it, before the stop-loss is cancelled.
  s.orderStatus = b => (b.oid === auto.cloidOf(lc)
    ? { status: 'order', order: { status: 'filled', order: { oid: 99, origSz: String(copied), sz: '0', limitPx: '1800' } } }
    : { status: 'order', order: { status: 'open', order: { origSz: String(copied), sz: String(copied), limitPx: '1700' } } });
  s.fills = [{ oid: 77, sz: String(copied), px: '1832' }, { oid: 99, sz: String(copied), px: '1832' }];
  await s.db.query(`UPDATE hl_auto_intents SET finished_at = now() - interval '5 minutes' WHERE id = $1`, [lc.id]);
  const query = s.db.query;
  s.db.query = async (sql, params) => {
    if (/^SELECT \* FROM hl_auto_intents WHERE id = \$1/.test(sql) && params?.[0] === open.id) throw new Error('the service stopped');
    return query.call(s.db, sql, params);
  };
  let n = s.sent.length;
  try { await auto.reconcile(); } finally { s.db.query = query; }
  assert.equal(s.sent.slice(n).filter(b => b.action.type === 'cancel').length, 0, 'stopped before the cancel');
  ({ rows: [lc] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [lc.id]));
  assert.equal(lc.status, 'done');
  assert.ok(lc.exits_missing_since, 'the cleanup was recorded with the close');
  assert.match(lc.error, /stop-loss and take-profit are being cancelled: if this note stays, cancel them on the Perps page/, 'the user is told now');
  return { s, lc };
}

test('a copy\'s close read back as filled records its exits\' cleanup with it: a stop before the cancel leaves it to the next passes', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const rb = await readBackThenStop(t);
  const { s } = rb;
  let { lc } = rb;
  let n;
  // The next passes find the stop-loss still resting and cancel it.
  await s.db.query(`UPDATE hl_auto_intents SET exits_missing_since = now() - interval '2 minutes' WHERE id = $1`, [lc.id]);
  n = s.sent.length;
  await auto.restoreExits();
  const cancels = s.sent.slice(n).filter(b => b.action.type === 'cancel');
  assert.equal(cancels.length, 1);
  assert.deepEqual(cancels[0].action.cancels.map(c => c.o), [2]);
  ({ rows: [lc] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [lc.id]));
  assert.equal(lc.exits_missing_since, null);
  assert.ok(lc.result.some(x => x.rechecked) && lc.result.some(x => x.cancelled?.includes(2)));
  assert.doesNotMatch(lc.error, /being cancelled/); assert.match(lc.error, /Its stop-loss and take-profit were cancelled\./);
  // Nothing more is sent after that.
  n = s.sent.length;
  await auto.restoreExits();
  assert.equal(s.sent.length, n);
});

test('a copy\'s close read back as filled whose exits the next passes can\'t cancel in time warns the user', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const rb = await readBackThenStop(t);
  const { s } = rb;
  let { lc } = rb;
  await s.db.query(`UPDATE hl_auto_intents SET exits_missing_since = now() - interval '31 minutes' WHERE id = $1`, [lc.id]);
  const n = s.sent.length;
  await auto.restoreExits();
  assert.equal(s.sent.length, n, 'given up: nothing sent');
  ({ rows: [lc] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [lc.id]));
  assert.equal(lc.exits_missing_since, null);
  assert.doesNotMatch(lc.error, /being cancelled/);
  assert.match(lc.error, /couldn't be cancelled: cancel it on the Perps page/, 'the warning stays');
});

test('a copy\'s close with nothing held still looks for the copy\'s stop-loss and cancels it', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const leader = ethers.Wallet.createRandom().address.toLowerCase();
  s.held[leader] = [];
  s.onOrder = o => (o.t.trigger ? { resting: { oid: 2 } } : { filled: { totalSz: o.s, avgPx: o.p, oid: 77 } });
  await copy.follow(s.acct, { leader, trade_usd: 100, max_leverage: 2, stop_loss_pct: 5 });
  s.held[leader] = [pos('ETH', 2, 1832)];
  await copy.watch(leader); await auto.tick();
  const { rows: [open] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'long' AND coin = 'ETH'`);
  assert.equal(open.status, 'done');
  // The user closed the ETH themselves; the copy's stop-loss still rests. Then the trader closes.
  s.held[s.wallet] = [];
  s.held[leader] = [];
  s.orderStatus = b => (b.oid === 2 ? { status: 'order', order: { status: 'open', order: { oid: 2, origSz: '0.05', sz: '0.05' } } } : { status: 'unknownOid' });
  const n = s.sent.length;
  await copy.watch(leader); await auto.tick();
  const after = s.sent.slice(n);
  assert.equal(after.filter(b => b.action.type === 'order').length, 0, 'nothing to close');
  const cancels = after.filter(b => b.action.type === 'cancel');
  assert.deepEqual(cancels.flatMap(b => b.action.cancels.map(c => c.o)), [2], 'its stop-loss is cancelled');
  const { rows: [cl] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'close'`);
  assert.equal(cl.status, 'failed');
  assert.match(cl.error, /There is no ETH position to close: the copy is already closed/);
  assert.ok(cl.result.some(x => x.cancelled?.includes(2)));
  assert.equal(cl.exits_missing_since, null);
});

test('a copy its stop-loss already closed isn\'t closed again, and its take-profit, still resting, is cancelled', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const leader = ethers.Wallet.createRandom().address.toLowerCase();
  s.held[leader] = [];
  let next = 10;
  s.onOrder = o => (o.t.trigger ? { resting: { oid: next++ } } : { filled: { totalSz: o.s, avgPx: o.p, oid: 1 } });
  await copy.follow(s.acct, { leader, trade_usd: 100, max_leverage: 2, stop_loss_pct: 5, take_profit_pct: 10 });
  s.held[leader] = [pos('ETH', 2, 1832)];
  await copy.watch(leader); await auto.tick();
  const { rows: [open] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'long'`);
  const exits = open.result.filter(x => x.exit && x.oid).map(x => x.oid);
  assert.equal(exits.length, 2, 'a stop-loss and a take-profit');
  // The stop-loss filled; the take-profit still rests. The user then buys 1 ETH of their own; the trader closes.
  s.orderStatus = b => (b.oid === exits[0] ? { status: 'order', order: { status: 'filled', order: { origSz: '1', sz: '0', limitPx: '1700' } } }
    : { status: 'order', order: { status: 'open', order: { origSz: '1', sz: '1', limitPx: '2000' } } });
  s.held[s.wallet] = [pos('ETH', 1, 1832)];
  s.held[leader] = [];
  const n = s.sent.length;
  await copy.watch(leader); await auto.tick();
  const after = s.sent.slice(n);
  assert.equal(after.filter(b => b.action.type === 'order').length, 0, 'the user\'s own ETH isn\'t touched');
  const cancels = after.filter(b => b.action.type === 'cancel');
  assert.equal(cancels.length, 1);
  assert.deepEqual(cancels[0].action.cancels.map(c => c.o), [exits[1]], 'the take-profit can\'t close the user\'s own ETH later');
  const { rows: [c] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'close'`);
  assert.equal(c.status, 'failed'); assert.match(c.error, /already closed by its own stop-loss/);
  assert.ok(c.result.some(x => x.cancelled?.includes(exits[1])));
  assert.doesNotMatch(c.error, /being cancelled/, 'cancelled: the note that it was under way is gone');
  assert.equal(c.exits_missing_since, null);
});

test('a copy\'s close that sends nothing records its exits\' cancel with it: a stop in between leaves it to the next passes', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const leader = ethers.Wallet.createRandom().address.toLowerCase();
  s.held[leader] = [];
  let next = 10;
  s.onOrder = o => (o.t.trigger ? { resting: { oid: next++ } } : { filled: { totalSz: o.s, avgPx: o.p, oid: 1 } });
  await copy.follow(s.acct, { leader, trade_usd: 100, max_leverage: 2, stop_loss_pct: 5, take_profit_pct: 10 });
  s.held[leader] = [pos('ETH', 2, 1832)];
  await copy.watch(leader); await auto.tick();
  const { rows: [open] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'long'`);
  const exits = open.result.filter(x => x.exit && x.oid).map(x => x.oid);
  s.orderStatus = b => (b.oid === exits[0] ? { status: 'order', order: { status: 'filled', order: { origSz: '1', sz: '0', limitPx: '1700' } } }
    : { status: 'order', order: { status: 'open', order: { origSz: '1', sz: '1', limitPx: '2000' } } });
  s.held[s.wallet] = [pos('ETH', 1, 1832)];
  s.held[leader] = [];
  // The service stops right after recording the failed close, before the take-profit is cancelled.
  const query = s.db.query;
  let recorded = false;
  s.db.query = async (sql, params) => {
    if (recorded && /^SELECT \* FROM hl_auto_intents WHERE id = \$1/.test(sql) && params?.[0] === open.id) throw new Error('the service stopped');
    const out = await query.call(s.db, sql, params);
    if (/SET status = 'failed', error = \$2, finished_at = now\(\),\s+result/.test(sql)) recorded = true;
    return out;
  };
  let n = s.sent.length;
  try { await copy.watch(leader); await auto.tick(); } finally { s.db.query = query; }
  assert.ok(recorded);
  assert.equal(s.sent.slice(n).filter(b => b.action.type === 'cancel').length, 0, 'stopped before the cancel');
  let { rows: [c] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'close'`);
  assert.equal(c.status, 'failed');
  assert.ok(c.exits_missing_since, 'the cancel was recorded with the failed close');
  assert.match(c.error, /already closed by its own stop-loss.*stop-loss and take-profit are being cancelled: if this note stays/);
  // The next passes cancel the take-profit and tell the user.
  await s.db.query(`UPDATE hl_auto_intents SET exits_missing_since = now() - interval '2 minutes' WHERE id = $1`, [c.id]);
  n = s.sent.length;
  await auto.restoreExits();
  const cancels = s.sent.slice(n).filter(b => b.action.type === 'cancel');
  assert.deepEqual(cancels.flatMap(b => b.action.cancels.map(x => x.o)), [exits[1]]);
  ({ rows: [c] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [c.id]));
  assert.equal(c.exits_missing_since, null);
  assert.match(c.error, /Its stop-loss and take-profit were cancelled\./);
});

test('a copy whose stop-loss has triggered but not filled isn\'t closed yet, and its take-profit isn\'t cancelled', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const leader = ethers.Wallet.createRandom().address.toLowerCase();
  s.held[leader] = [];
  let next = 10;
  s.onOrder = o => (o.t.trigger ? { resting: { oid: next++ } } : { filled: { totalSz: o.s, avgPx: o.p, oid: 1 } });
  await copy.follow(s.acct, { leader, trade_usd: 100, max_leverage: 2, stop_loss_pct: 5, take_profit_pct: 10 });
  s.held[leader] = [pos('ETH', 2, 1832)];
  await copy.watch(leader); await auto.tick();
  const { rows: [open] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'long'`);
  const exits = open.result.filter(x => x.exit && x.oid).map(x => x.oid);
  const copied = Number(orders(s).find(b => !b.action.orders[0].r && !b.action.orders[0].t.trigger).action.orders[0].s);
  // The stop-loss has triggered (an order now, not yet filled); the take-profit rests. The trader closes.
  let slStatus = 'triggered';
  s.orderStatus = b => (b.oid === exits[0] ? { status: 'order', order: { status: slStatus, order: { origSz: String(copied), sz: slStatus === 'filled' ? '0' : String(copied), limitPx: '1700' } } }
    : { status: 'order', order: { status: 'open', order: { origSz: String(copied), sz: String(copied), limitPx: '2000' } } });
  s.held[s.wallet] = [pos('ETH', copied, 1832)];
  s.held[leader] = [];
  let n = s.sent.length;
  await copy.watch(leader); await auto.tick();
  assert.equal(s.sent.slice(n).length, 0, 'nothing sent: no close, and the take-profit isn\'t cancelled while the stop-loss settles');
  let { rows: [c] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'close'`);
  assert.equal(c.status, 'queued'); assert.ok(c.tried_at); assert.match(c.error, /triggered and hasn't settled/);
  // Once it has filled, the copy is closed: nothing is sent but the take-profit's cancel.
  slStatus = 'filled';
  s.held[s.wallet] = [];
  s.held[s.wallet] = [pos('ETH', 1, 1832)]; // the user's own ETH, bought since
  n = s.sent.length;
  await auto.tick();
  const after = s.sent.slice(n);
  assert.equal(after.filter(b => b.action.type === 'order').length, 0);
  assert.deepEqual(after.filter(b => b.action.type === 'cancel').map(b => b.action.cancels.map(x => x.o)), [[exits[1]]]);
  ({ rows: [c] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'close'`));
  assert.equal(c.status, 'failed'); assert.match(c.error, /already closed by its own stop-loss/);
});

test('a read-back signs no cancel once the user has stopped automatic trading, while RektBull has paused it, or once the agent is gone (the grant ends)', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const stops = require('../src/admin/stops');
  for (const how of ['revoked', 'paused', 'replaced']) {
    const s = await setup(t);
    const leader = ethers.Wallet.createRandom().address.toLowerCase();
    s.held[leader] = [];
    s.onOrder = o => (o.t.trigger ? { resting: { oid: 2 } } : { filled: { totalSz: o.s, avgPx: o.p, oid: 1 } });
    await copy.follow(s.acct, { leader, trade_usd: 100, max_leverage: 2, stop_loss_pct: 5 });
    s.held[leader] = [pos('ETH', 2, 1832)];
    await copy.watch(leader); await auto.tick();
    const eth = Number(orders(s).find(b => !b.action.orders[0].r && !b.action.orders[0].t.trigger).action.orders[0].s);
    s.orderStatus = () => ({ status: 'order', order: { status: 'open', order: { origSz: '1', sz: '1', limitPx: '62000' } } });
    s.held[s.wallet] = [pos('ETH', eth + 5, 1832)];
    s.held[leader] = [];
    // The close's answer is lost; then the user stops automatic trading (or RektBull pauses it); then it's read back.
    const keep = s.onOrder;
    s.onOrder = o => { if (o.r && !o.t.trigger) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); return keep(o); };
    await copy.watch(leader); await auto.tick();
    s.onOrder = keep;
    let { rows: [lc] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'close'`);
    assert.equal(lc.status, 'unknown');
    if (how === 'revoked') await auto.revoke(s.acct);
    else if (how === 'paused') await stops.set('auto_trading', true, { wallet: '0xadmin', reason: 'test' });
    else s.agentListed = false; // the user replaced RektBull's agent on Hyperliquid: the grant ends, as before an order
    t.after(() => stops.set('auto_trading', false, { wallet: '0xadmin', reason: 'test' }).catch(() => {}));
    s.orderStatus = b => (b.oid === auto.cloidOf(lc)
      ? { status: 'order', order: { status: 'filled', order: { oid: 99, origSz: String(eth), sz: '0', limitPx: '1800' } } }
      : { status: 'order', order: { status: 'open', order: { origSz: '1', sz: '1', limitPx: '62000' } } });
    s.fills = [{ oid: 99, sz: String(eth), px: '1832' }];
    await s.db.query(`UPDATE hl_auto_intents SET finished_at = now() - interval '5 minutes' WHERE id = $1`, [lc.id]);
    const n = s.sent.length;
    await auto.reconcile();
    assert.equal(s.sent.slice(n).length, 0, `${how}: nothing is signed`);
    ({ rows: [lc] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [lc.id]));
    assert.equal(lc.status, 'done', 'what it did is still recorded');
    assert.ok(lc.result.some(x => x.not_cancelled?.includes(2)));
    assert.match(lc.error, /couldn't be cancelled: cancel it on the Perps page/, 'the user is told to cancel it');
    assert.ok(lc.exits_missing_since, 'its cancel is to be tried again');
    // The next passes: while paused, nothing; once the pause ends, the cancel is sent again (and the user told it was
    // done); once the grant has ended, never.
    await s.db.query(`UPDATE hl_auto_intents SET exits_missing_since = now() - interval '2 minutes' WHERE id = $1`, [lc.id]);
    await auto.restoreExits();
    if (how === 'paused') {
      assert.equal(s.sent.slice(n).length, 0, 'paused: nothing signed yet');
      await stops.set('auto_trading', false, { wallet: '0xadmin', reason: 'test' });
      await auto.restoreExits();
      const cancels = s.sent.slice(n).filter(b => b.action.type === 'cancel');
      assert.equal(cancels.length, 1);
      assert.deepEqual(cancels[0].action.cancels.map(c => c.o), [2]);
      ({ rows: [lc] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [lc.id]));
      assert.equal(lc.exits_missing_since, null);
      assert.match(lc.error, /its stop-loss and take-profit were cancelled after a delay/);
      assert.doesNotMatch(lc.error, /couldn't be cancelled/);
    } else {
      assert.equal(s.sent.slice(n).length, 0, `${how}: nothing signed`);
      ({ rows: [lc] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [lc.id]));
      assert.equal(lc.exits_missing_since, null, 'given up: the user was told');
      assert.match(lc.error, /couldn't be cancelled: cancel it on the Perps page/);
    }
    const { rows: [g] } = await s.db.query('SELECT status FROM hl_auto_grants WHERE account_id = $1', [s.acct.id]);
    assert.equal(g.status, how === 'paused' ? 'active' : 'revoked', `${how}: the grant`);
  }
});

test('a copy\'s close that couldn\'t reach the signing service waits and is tried again; it isn\'t dropped', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const leader = ethers.Wallet.createRandom().address.toLowerCase();
  s.held[leader] = [];
  s.onOrder = o => (o.t.trigger ? { resting: { oid: 2 } } : { filled: { totalSz: o.s, avgPx: o.p, oid: 1 } });
  await copy.follow(s.acct, { leader, trade_usd: 100, max_leverage: 2, stop_loss_pct: 5 });
  s.held[leader] = [pos('ETH', 2, 1832)];
  await copy.watch(leader); await auto.tick();
  const eth = Number(orders(s).find(b => !b.action.orders[0].r && !b.action.orders[0].t.trigger).action.orders[0].s);
  s.held[s.wallet] = [pos('ETH', eth, 1832)];
  s.orderStatus = b => (b.oid === 2 ? { status: 'order', order: { status: 'open', order: { origSz: String(eth), sz: String(eth), limitPx: '1700' } } } : { status: 'unknownOid' });
  s.fills = [];
  // The trader closes; the signing service can't be reached.
  const signerClient = require('../src/signer/client');
  const sign = signerClient.sign;
  t.after(() => { signerClient.sign = sign; });
  signerClient.sign = async () => { throw new signerClient.SignerUnavailable('RektBull\'s signing service couldn\'t be reached (ECONNREFUSED)'); };
  s.held[leader] = [];
  const n = s.sent.length;
  await copy.watch(leader); await auto.tick();
  let { rows: [c] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'close'`);
  assert.equal(c.status, 'queued', 'back in the queue');
  assert.match(c.error, /Waiting: RektBull's signing service couldn't be reached/);
  assert.equal(s.sent.length, n, 'nothing sent');
  // It's back: the close goes out.
  signerClient.sign = sign;
  await auto.tick();
  ({ rows: [c] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [c.id]));
  assert.equal(c.status, 'done');
  assert.ok(s.sent.slice(n).some(b => b.action.type === 'order' && b.action.orders[0].r && !b.action.orders[0].t.trigger), 'the copy closed');
});

test('an order bigger than its share of the book is sized down, and says why; one too small for any order isn\'t sent', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  // About $1,200 on each side within the band: at most 25% of it, about $300, of a $400 order.
  s.bookUsd = 1200;
  await auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 400, leverage: 2 });
  await auto.tick();
  const o = orders(s).find(b => !b.action.orders[0].r).action.orders[0];
  const mark = hlSigner.marketIn(fixture('metaAndAssetCtxs'), 'BTC').mark;
  // 25% of $1,200 is $300, and the trade service sizes to 90% of that ($270), under the signing service's exact share.
  assert.ok(Number(o.s) * mark <= 270 && Number(o.s) * mark > 260, `sent $${Number(o.s) * mark}`);
  const { rows: [i] } = await s.db.query(`SELECT status, error FROM hl_auto_intents WHERE account_id = $1`, [s.acct.id]);
  assert.equal(i.status, 'done');
  assert.match(i.error, /^Sized down from \$400 to \$2[67]\d: BTC's book within 0\.5% of the mark holds only enough for that/);

  // $30 a side: $7 at most, under Hyperliquid's smallest order. Nothing sent.
  s.bookUsd = 30;
  const n = orders(s).length;
  await auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 100, leverage: 2 });
  await auto.tick();
  assert.equal(orders(s).length, n);
  const { rows: [j] } = await s.db.query(`SELECT status, error FROM hl_auto_intents WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1`, [s.acct.id]);
  assert.equal(j.status, 'failed');
  assert.match(j.error, /book is too thin/);
});

test('an open checked against terms that changed meanwhile isn\'t sent', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 100, leverage: 2 });
  // The user's newer terms are written to the grant while the open is being checked (setTerms writes them before
  // sending them to the signing service).
  s.onAccountRead = () => s.db.query(`UPDATE hl_auto_grants SET terms = jsonb_set(terms, '{issuedAt}', to_jsonb((terms->>'issuedAt')::bigint + 1000))`);
  const n = s.sent.length;
  await auto.tick();
  assert.equal(s.onAccountRead, null, 'the terms changed mid-check');
  const { rows: [r] } = await s.db.query(`SELECT status, error FROM hl_auto_intents WHERE side = 'long'`);
  assert.equal(r.status, 'failed');
  assert.match(r.error, /terms for automatic trading changed while this was being checked/);
  assert.equal(s.sent.length, n, 'nothing sent');
});

/** An open with a stop-loss and take-profit that filled, but whose exits' answer was lost: the row, the exits sent. */
async function openWithLostExits(s, o = {}) {
  s.onOrder = x => (x.t.trigger ? { resting: { oid: 900 + (x.t.trigger.tpsl === 'tp' ? 1 : 0) } } : { filled: { totalSz: x.s, avgPx: o.avgPx || x.p, oid: 55 } });
  s.loseTriggers = 1;
  await auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 100, leverage: 2, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  const { rows: [r] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'long'`);
  assert.equal(r.status, 'done');
  assert.ok(r.exits_missing_since, 'marked: its exits are still to place');
  assert.match(r.error, /stop-loss or take-profit isn't placed yet: RektBull is placing it/);
  s.loseTriggers = 0; // (unused when the signing service refused the exits before they were sent)
  const entry = r.result.find(x => x.filled && !x.exit);
  s.held[s.wallet] = [pos('BTC', entry.size, entry.avg_px)];
  // Past the exits' expiresAfter: the next pass may place them.
  await s.db.query(`UPDATE hl_auto_intents SET exits_missing_since = now() - interval '2 minutes' WHERE id = $1`, [r.id]);
  return r;
}
const row = async (s, id) => (await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [id])).rows[0];
const triggersSent = (s, from) => s.sent.slice(from).filter(b => b.action.type === 'order' && b.action.orders.some(o => o.t.trigger));

test('an open whose stop-loss and take-profit weren\'t placed gets them on the next pass, even while RektBull has paused', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const r = await openWithLostExits(s);
  assert.equal(s.lost.length, 1);
  const stops = require('../src/admin/stops');
  await stops.set('auto_trading', true, { wallet: '0xadmin', reason: 'test' });
  t.after(() => stops.set('auto_trading', false, { wallet: '0xadmin', reason: 'test' }).catch(() => {}));
  // Hyperliquid never had them: placed now, with the client ids they were first sent with.
  const n = s.sent.length;
  await auto.tick();
  const sent = triggersSent(s, n);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].action.orders.map(o => [o.t.trigger.tpsl, o.r, o.c]), [['sl', true, auto.exitCloid(r, 'sl')], ['tp', true, auto.exitCloid(r, 'tp')]]);
  assert.deepEqual(sent[0].action.orders.map(o => o.c), s.lost[0].action.orders.map(o => o.c), 'the same client ids as the lost send');
  const u = await row(s, r.id);
  assert.equal(u.exits_missing_since, null);
  assert.match(u.error, /Its stop-loss and take-profit were placed after a delay/);
  assert.deepEqual(u.result.filter(x => x.exit && x.oid).map(x => x.tpsl), ['sl', 'tp']);
  // Done: the next pass sends nothing.
  await auto.tick();
  assert.equal(triggersSent(s, n).length, 1);
});

test('missing exits Hyperliquid took after all are read back, never sent twice; none once the position is gone; none past the price', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  let r = await openWithLostExits(s);
  // The lost send landed: Hyperliquid knows both client ids.
  s.orderStatus = b => ([auto.exitCloid(r, 'sl'), auto.exitCloid(r, 'tp')].includes(b.oid)
    ? { status: 'order', order: { status: 'open', order: { oid: b.oid === auto.exitCloid(r, 'sl') ? 900 : 901, origSz: '0.001', sz: '0.001' } } }
    : { status: 'unknownOid' });
  let n = s.sent.length;
  await auto.restoreExits();
  assert.equal(triggersSent(s, n).length, 0, 'nothing sent twice');
  let u = await row(s, r.id);
  assert.equal(u.exits_missing_since, null);
  assert.deepEqual(u.result.filter(x => x.read_back).map(x => [x.tpsl, x.oid]), [['sl', 900], ['tp', 901]]);

  // The position was closed meanwhile: nothing to protect, nothing placed, and the user told.
  await s.db.query('DELETE FROM hl_auto_intents');
  s.orderStatus = () => ({ status: 'unknownOid' });
  r = await openWithLostExits(s);
  s.held[s.wallet] = [];
  n = s.sent.length;
  await auto.restoreExits();
  assert.equal(triggersSent(s, n).length, 0);
  u = await row(s, r.id);
  assert.equal(u.exits_missing_since, null);
  assert.match(u.error, /The position was closed before its stop-loss and take-profit was placed: none is needed now/);

  // The price has passed the stop-loss (filled 20% over the mark: its 5% stop is above it): the take-profit is placed,
  // the stop-loss isn't (it would fire at once), and the user is told to close or protect the position.
  await s.db.query('DELETE FROM hl_auto_intents');
  const mark = Number(fixture('metaAndAssetCtxs')[1][0].markPx);
  r = await openWithLostExits(s, { avgPx: String(Math.round(mark * 1.2)) });
  n = s.sent.length;
  await auto.restoreExits();
  const sent = triggersSent(s, n);
  assert.deepEqual(sent.flatMap(b => b.action.orders.map(o => o.t.trigger.tpsl)), ['tp']);
  u = await row(s, r.id);
  assert.equal(u.exits_missing_since, null);
  assert.match(u.error, /Its take-profit was placed after a delay\. The price \(.*\) passed its stop-loss \(.*\) before it could be placed, so it wasn't: close or protect the position on the Perps page/);
});

test('missing exits are left to the user, and they\'re told, once automatic trading ends or after 30 minutes', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  let r = await openWithLostExits(s);
  await s.db.query(`UPDATE hl_auto_intents SET exits_missing_since = now() - interval '31 minutes' WHERE id = $1`, [r.id]);
  let n = s.sent.length;
  await auto.restoreExits();
  assert.equal(triggersSent(s, n).length, 0);
  let u = await row(s, r.id);
  assert.equal(u.exits_missing_since, null);
  assert.match(u.error, /its stop-loss and take-profit couldn't be placed: RektBull tried for 30 minutes\. Set them on the Perps page/);

  await s.db.query('DELETE FROM hl_auto_intents');
  r = await openWithLostExits(s);
  await auto.revoke(s.acct);
  n = s.sent.length;
  await auto.restoreExits();
  assert.equal(triggersSent(s, n).length, 0);
  u = await row(s, r.id);
  assert.match(u.error, /couldn't be placed: automatic trading ended for this account first\. Set them on the Perps page/);

  // Handed back only after looking for them: the lost send's stop-loss landed (Hyperliquid holds it), its take-profit
  // can't be read. The user isn't told to set the stop-loss again, and is told the take-profit's state is unknown.
  await s.db.query('DELETE FROM hl_auto_intents');
  await s.db.query(`UPDATE hl_auto_grants SET status = 'active'`).catch(() => {});
  r = await openWithLostExits(s);
  s.orderStatus = b => {
    if (b.oid === auto.exitCloid(r, 'sl')) return { status: 'order', order: { status: 'open', order: { oid: 950, origSz: '0.001', sz: '0.001' } } };
    if (b.oid === auto.exitCloid(r, 'tp')) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    return { status: 'unknownOid' };
  };
  await s.db.query(`UPDATE hl_auto_intents SET exits_missing_since = now() - interval '31 minutes' WHERE id = $1`, [r.id]);
  n = s.sent.length;
  await auto.restoreExits();
  assert.equal(triggersSent(s, n).length, 0, 'nothing signed');
  u = await row(s, r.id);
  assert.equal(u.exits_missing_since, null);
  assert.match(u.error, /Hyperliquid shows its stop-loss placed though the answer was lost: check on the Perps page/);
  assert.match(u.error, /Whether its take-profit was placed \(its answer was lost\) couldn't be read from Hyperliquid, and RektBull has stopped trying: check the Perps page, and set it there if it isn't/);
  assert.doesNotMatch(u.error, /couldn't be placed/, 'not told either failed: one is there, the other unknown');
  assert.deepEqual(u.result.filter(x => x.read_back).map(x => [x.tpsl, x.oid]), [['sl', 950]], 'recorded: a copy\'s close would cancel it');
});

test('missing exits: one Hyperliquid rejected isn\'t counted as placed; none on a position reduced since', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  // The lost send reached Hyperliquid, which rejected the stop-loss and never saw the take-profit: the take-profit is
  // placed, the stop-loss isn't sent again under its client id, and the user is told.
  let r = await openWithLostExits(s);
  s.orderStatus = b => (b.oid === auto.exitCloid(r, 'sl') ? { status: 'order', order: { status: 'rejected', order: { oid: 960, origSz: '0.001', sz: '0.001' } } } : { status: 'unknownOid' });
  let n = s.sent.length;
  await auto.restoreExits();
  assert.deepEqual(triggersSent(s, n).flatMap(b => b.action.orders.map(o => o.t.trigger.tpsl)), ['tp']);
  let u = await row(s, r.id);
  assert.equal(u.exits_missing_since, null);
  assert.deepEqual(u.result.filter(x => x.exit && x.oid).map(x => x.tpsl), ['tp'], 'the rejected stop-loss isn\'t recorded as placed');
  assert.match(u.error, /Its take-profit was placed after a delay\. The position opened, but its stop-loss couldn't be placed: Hyperliquid shows it rejected\. Set it on the Perps page/);

  // Something sold BTC since the open (the user closed it and opened another long): the old open's exits, at its fill
  // price, aren't put on what's held now.
  await s.db.query('DELETE FROM hl_auto_intents');
  s.orderStatus = () => ({ status: 'unknownOid' });
  r = await openWithLostExits(s);
  s.fills = [{ coin: 'BTC', side: 'A', time: Date.now(), oid: 4242, sz: '0.001', px: '65000' }];
  n = s.sent.length;
  await auto.restoreExits();
  assert.equal(triggersSent(s, n).length, 0);
  u = await row(s, r.id);
  assert.equal(u.exits_missing_since, null);
  assert.match(u.error, /its stop-loss and take-profit couldn't be placed: the position was reduced or closed since it opened/);
  s.fills = [];
});

test('a copy\'s missing exits wait while its close is under way; its close cancels one that landed though its answer was lost', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const leader = ethers.Wallet.createRandom().address.toLowerCase();
  s.held[leader] = [];
  s.onOrder = o => (o.t.trigger ? { resting: { oid: 2 } } : { filled: { totalSz: o.s, avgPx: o.p, oid: 1 } });
  await copy.follow(s.acct, { leader, trade_usd: 100, max_leverage: 2, stop_loss_pct: 5 });
  s.loseTriggers = 1; // the copy's stop-loss is sent, and its answer lost
  s.held[leader] = [pos('ETH', 2, 1832)];
  await copy.watch(leader); await auto.tick();
  s.loseTriggers = 0;
  const { rows: [open] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'long'`);
  assert.ok(open.exits_missing_since);
  const eth = Number(open.result.find(x => x.filled && !x.exit).size);
  s.held[s.wallet] = [pos('ETH', eth, 1832)];
  await s.db.query(`UPDATE hl_auto_intents SET exits_missing_since = now() - interval '2 minutes' WHERE id = $1`, [open.id]);

  // The trader closes: the copy is marked closed as its close is queued, but nothing has closed yet. The missing
  // stop-loss isn't given up on (the close could still fail), and isn't placed while the close is on its way.
  s.held[leader] = [];
  await copy.watch(leader);
  const { rows: [c] } = await s.db.query(`SELECT status FROM hl_copy_trades WHERE open_intent = $1`, [open.id]);
  assert.equal(c.status, 'closed');
  let n = s.sent.length;
  await auto.restoreExits();
  assert.equal(s.sent.length, n, 'nothing sent');
  assert.ok((await row(s, open.id)).exits_missing_since, 'still to place');

  // The lost stop-loss did land: the close finds it by its client id, though its order id was never recorded, and
  // cancels it, so it can't close part of the user's own ETH later.
  // (Hyperliquid answers by either id, and shows the client id it was placed with.)
  s.orderStatus = b => ([auto.exitCloid(open, 'sl'), 950].includes(b.oid) ? { status: 'order', order: { status: 'open', order: { oid: 950, cloid: auto.exitCloid(open, 'sl'), origSz: String(eth), sz: String(eth) } } } : { status: 'unknownOid' });
  n = s.sent.length;
  await auto.tick();
  const { rows: [cl] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'close'`);
  assert.equal(cl.status, 'done');
  const cancels = s.sent.slice(n).filter(b => b.action.type === 'cancel');
  assert.deepEqual(cancels.flatMap(b => b.action.cancels.map(x => x.o)), [950]);
  // Its close filled: nothing is left to protect (and Hyperliquid now shows the stop-loss cancelled).
  s.orderStatus = b => (b.oid === auto.exitCloid(open, 'sl') ? { status: 'order', order: { status: 'canceled', order: { oid: 950, origSz: String(eth), sz: String(eth) } } } : { status: 'unknownOid' });
  s.held[s.wallet] = [];
  n = s.sent.length;
  await auto.restoreExits();
  assert.equal(triggersSent(s, n).length, 0);
  const u = await row(s, open.id);
  assert.equal(u.exits_missing_since, null);
  assert.match(u.error, /The copy closed before its stop-loss was placed: none is needed now/);
});

test('what the user traded before a copy filled isn\'t counted against it (#215 review)', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const leader = ethers.Wallet.createRandom().address.toLowerCase();
  s.held[leader] = [];
  s.onOrder = o => (o.t.trigger ? { resting: { oid: 2 } } : { filled: { totalSz: o.s, avgPx: o.p, oid: 1 } });
  await copy.follow(s.acct, { leader, trade_usd: 100, max_leverage: 2, stop_loss_pct: 5 });
  s.held[leader] = [pos('ETH', 2, 1832)];
  await copy.watch(leader); await auto.tick();
  const { rows: [open] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'long'`);
  const eth = Number(open.result.find(x => x.filled && !x.exit).size);
  s.held[s.wallet] = [pos('ETH', eth, 1832)];
  s.orderStatus = () => ({ order: { status: 'open' } }); // the copy's stop-loss still rests
  const queued = new Date(open.created_at).getTime();
  // After the copy was queued and before it filled, the user bought 1 ETH and sold it again; then the copy filled.
  s.fills = [
    { coin: 'ETH', side: 'B', time: queued + 1, oid: 5001, sz: '1', px: '1832' },
    { coin: 'ETH', side: 'A', time: queued + 2, oid: 5002, sz: '1', px: '1832' },
    { coin: 'ETH', side: 'B', time: queued + 3, oid: 1, sz: String(eth), px: '1832' },
  ];
  s.held[leader] = [];
  const n = s.sent.length;
  await copy.watch(leader); await auto.tick();
  const closes = s.sent.slice(n).filter(b => b.action.type === 'order').flatMap(b => b.action.orders).filter(o => o.r && !o.t.trigger);
  assert.equal(closes.length, 1, 'the copy is closed');
  assert.ok(Math.abs(Number(closes[0].s) - eth) < 1e-9, `all of it (${eth}): that sale was of the user's own ETH, before the copy filled; not ${closes[0].s}`);
});

test('a copy\'s close looks for an exit recorded without its order id, and waits while it can\'t be read; what something else closed of the position counts against the copy first', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const leader = ethers.Wallet.createRandom().address.toLowerCase();
  s.held[leader] = [];
  s.onOrder = o => (o.t.trigger ? { resting: { oid: 2 } } : { filled: { totalSz: o.s, avgPx: o.p, oid: 1 } });
  await copy.follow(s.acct, { leader, trade_usd: 100, max_leverage: 2, stop_loss_pct: 5 });
  s.loseTriggers = 1; // the copy's stop-loss is sent, and its answer lost
  s.held[leader] = [pos('ETH', 2, 1832)];
  await copy.watch(leader); await auto.tick();
  s.loseTriggers = 0;
  const { rows: [open] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'long'`);
  const eth = Number(open.result.find(x => x.filled && !x.exit).size);
  s.held[s.wallet] = [pos('ETH', eth, 1832)];

  // The trader closes; whether the lost stop-loss reached Hyperliquid can't be read: the close waits, nothing sent.
  s.orderStatus = () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); };
  s.held[leader] = [];
  let n = s.sent.length;
  await copy.watch(leader); await auto.tick();
  let { rows: [c] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'close'`);
  assert.equal(c.status, 'queued');
  assert.match(c.error, /Waiting: .*couldn't be read from Hyperliquid/);
  assert.equal(s.sent.length, n, 'nothing sent');

  // Read now (Hyperliquid never had it). The user sold part of the copy by hand and bought 1 ETH of their own: that sale
  // counts as closing the copy first, so only the rest of the copy is closed, never their 1 ETH (OPEN_ITEMS 9).
  s.orderStatus = () => ({ status: 'unknownOid' });
  const part = Math.round(eth / 4 * 10000) / 10000;
  s.fills = [{ coin: 'ETH', side: 'A', time: Date.now(), oid: 4242, sz: String(part), px: '1840' }, { coin: 'ETH', side: 'B', time: Date.now(), oid: 4241, sz: '1', px: '1840' }];
  s.held[s.wallet] = [pos('ETH', eth - part + 1, 1832)];
  await s.db.query(`UPDATE hl_auto_intents SET tried_at = NULL WHERE id = $1`, [c.id]);
  n = s.sent.length;
  await auto.tick();
  const partClose = s.sent.slice(n).filter(b => b.action.type === 'order').flatMap(b => b.action.orders).filter(o => o.r);
  assert.equal(partClose.length, 1);
  assert.ok(Math.abs(Number(partClose[0].s) - (eth - part)) < 1e-9, `closes ${eth - part} (the copy less what the user sold of it), not ${partClose[0].s}`);
  ({ rows: [c] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [c.id]));
  assert.equal(c.status, 'done');
  // Another close of the same copy (as when the trader opens and exits again), after the user sold the rest of it by
  // hand and bought their own again: what's held now is the user's own, so nothing is closed, and they're told.
  c = (await s.db.query(`INSERT INTO hl_auto_intents (id, account_id, grant_id, coin, side, size_usd, leverage, source, follow_id, close_of)
    SELECT gen_random_uuid(), account_id, grant_id, coin, 'close', size_usd, leverage, source, follow_id, id FROM hl_auto_intents WHERE id = $1 RETURNING *`, [open.id])).rows[0];
  s.held[s.wallet] = [pos('ETH', eth, 1832)];
  s.fills = [{ coin: 'ETH', side: 'A', time: Date.now(), oid: 4242, sz: String(part), px: '1840' }, { coin: 'ETH', side: 'B', time: Date.now(), oid: 4241, sz: '1', px: '1840' },
    { coin: 'ETH', side: 'A', time: Date.now(), oid: 4243, sz: String(eth), px: '1840' }];
  n = s.sent.length;
  await auto.tick();
  ({ rows: [c] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [c.id]));
  assert.equal(c.status, 'failed');
  assert.match(c.error, /Nothing to close: your ETH position was reduced outside copying since the copy opened, by at least what copying opened, so what's held now is your own/);
  assert.equal(s.sent.slice(n).filter(b => b.action.type === 'order').length, 0, 'the user\'s ETH isn\'t touched');
});

// A BTC long filled at 65000 with its liquidation at 60000: a 15% stop-loss (55250) is brought in to 60500 (AS2-4).
const liqAt = liq => { const p = pos('BTC', 0.0015, 65000); p.position.liquidationPx = String(liq); return p; };
const fill65k = x => ({ filled: { totalSz: x.s, avgPx: '65000', oid: 55 } });
const BROUGHT_IN = /stop-loss was placed at 60500, not 55250/;

test('#264 review 3: a brought-in stop-loss\'s note is kept when its take-profit is placed later', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  s.held[s.wallet] = [liqAt(60000)];
  s.onOrder = x => (!x.t.trigger ? fill65k(x) : x.t.trigger.tpsl === 'sl' ? { resting: { oid: 900 } } : { error: 'Order has invalid price.' });
  await auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 100, leverage: 2, stop_loss_pct: 15, take_profit_pct: 10 });
  await auto.tick();
  const { rows: [r] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'long'`);
  assert.match(r.error, BROUGHT_IN);
  assert.ok(r.exits_missing_since);
  s.onOrder = x => (x.t.trigger ? { resting: { oid: 901 } } : fill65k(x));
  s.orderStatus = b => (b.oid === auto.exitCloid(r, 'sl') ? { status: 'order', order: { status: 'open', order: { oid: 900, origSz: '0.0015', sz: '0.0015' } } } : { status: 'unknownOid' });
  await s.db.query(`UPDATE hl_auto_intents SET exits_missing_since = now() - interval '2 minutes' WHERE id = $1`, [r.id]);
  await auto.restoreExits();
  const u = await row(s, r.id);
  assert.equal(u.exits_missing_since, null);
  assert.match(u.error, /take-profit was placed after a delay/);
  assert.match(u.error, BROUGHT_IN, 'the page still shows the stop-loss as asked: the note that it was moved stays');
});

test('#264 review 3: a brought-in stop-loss is said to be placed only once Hyperliquid confirms it', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  s.held[s.wallet] = [liqAt(60000)];
  s.onOrder = x => (!x.t.trigger ? fill65k(x) : x.t.trigger.tpsl === 'sl' ? { error: 'Order has invalid price.' } : { resting: { oid: 901 } });
  await auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 100, leverage: 2, stop_loss_pct: 15, take_profit_pct: 10 });
  await auto.tick();
  const { rows: [r] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'long'`);
  assert.doesNotMatch(r.error, /stop-loss was placed at/, 'Hyperliquid refused it');
  assert.match(r.error, /isn't placed yet: RektBull is placing it/);
});

test('#264 review 3: an automatic trade\'s brought-in stop-loss keeps its note though its take-profit can\'t be sent', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  s.held[s.wallet] = [liqAt(60000)];
  // RektBull's own trade: the stop-loss and the take-profit go separately (each with its own fee), the take-profit
  // gets no answer.
  s.onOrder = x => { if (x.t.trigger?.tpsl === 'tp') throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); return x.t.trigger ? { resting: { oid: 900 } } : fill65k(x); };
  await auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 100, leverage: 2, stop_loss_pct: 15, take_profit_pct: 10 }, { source: 'agent', reason: 'test' });
  await auto.tick();
  const { rows: [r] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'long'`);
  assert.equal(r.status, 'done', r.error);
  assert.ok(r.result.some(x => x.exit && x.tpsl === 'sl' && x.oid), 'the stop-loss was placed');
  assert.match(r.error, BROUGHT_IN);
  assert.match(r.error, /isn't placed yet: RektBull is placing it/);
});

test('#264 review 3: what the user sold before the open filled is their own: its missing exits are still placed', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const r = await openWithLostExits(s);
  const entry = r.result.find(x => x.filled && !x.exit);
  assert.equal(Number(entry.oid), 55);
  // Queued ten minutes ago; the user sold some of their own BTC five minutes ago; the open filled a minute ago.
  await s.db.query(`UPDATE hl_auto_intents SET created_at = now() - interval '10 minutes' WHERE id = $1`, [r.id]);
  s.fills = [
    { coin: 'BTC', side: 'A', sz: '0.5', px: '65000', oid: 777, tid: 1, time: Date.now() - 5 * 60000 },
    { coin: 'BTC', side: 'B', sz: String(entry.size), px: String(entry.avg_px), oid: 55, tid: 2, time: Date.now() - 60000 },
  ];
  const n = s.sent.length;
  await auto.restoreExits();
  assert.equal(triggersSent(s, n).length, 1, 'placed: nothing reduced the position since the open filled');
  assert.match((await row(s, r.id)).error, /stop-loss and take-profit were placed after a delay/);
});

test('#264 review 4: a stop-loss placed by a later pass keeps its note when its take-profit\'s answer is lost there', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  s.held[s.wallet] = [liqAt(60000)];
  const lost = () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); };
  // RektBull's own trade: the stop-loss and the take-profit are sent apart. Neither gets an answer at the open.
  s.onOrder = x => (x.t.trigger ? lost() : fill65k(x));
  await auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 100, leverage: 2, stop_loss_pct: 15, take_profit_pct: 10 }, { source: 'agent', reason: 'test' });
  await auto.tick();
  const { rows: [r] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE side = 'long'`);
  assert.ok(r.exits_missing_since);
  const due2 = () => s.db.query(`UPDATE hl_auto_intents SET exits_missing_since = now() - interval '2 minutes' WHERE id = $1`, [r.id]);
  // The next pass: the stop-loss is placed (brought in), the take-profit's answer is lost.
  s.onOrder = x => (x.t.trigger?.tpsl === 'tp' ? lost() : { resting: { oid: 900 } });
  await due2();
  await auto.restoreExits().catch(() => {});
  // The one after: the take-profit is placed; the stop-loss is read back.
  s.onOrder = () => ({ resting: { oid: 901 } });
  s.orderStatus = b => (b.oid === auto.exitCloid(r, 'sl') ? { status: 'order', order: { status: 'open', order: { oid: 900, origSz: '0.0015', sz: '0.0015' } } } : { status: 'unknownOid' });
  await due2();
  await auto.restoreExits();
  const u = await row(s, r.id);
  assert.equal(u.exits_missing_since, null, u.error);
  assert.match(u.error, /take-profit was placed after a delay/);
  assert.match(u.error, BROUGHT_IN);
});
