/**
 * Copy trading on Hyperliquid (hyperliquid/copy.js), against Postgres
 * (TEST_DATABASE_URL) and a stand-in Hyperliquid that records what it's sent.
 * Market data is the real answer recorded in test/fixtures/hyperliquid.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { giveAiCredits } = require('./helpers/aiCredits');
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
const { fakeKms, agentKeyFor, RING, WRAP_KEY } = require('./helpers/fakeKms');
let agent = null; // the account's own agent key, once made
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', PUBLIC_URL: 'https://rektbull.test', DATABASE_URL: DB || '',
  HL_ENABLED: 'true', HL_NETWORK: 'testnet', HL_AUTO_ENABLED: 'true', HL_COPY_ENABLED: 'true', KMS_HL_AGENT_KEY_RING: RING, KMS_AGENT_WRAP_KEY: WRAP_KEY, HL_WEIGHT_PER_MINUTE: '100000',
  HL_BUILDER_ADDRESS: '0x' + 'b1'.repeat(20), HL_BUILDER_FEE_TENTHS_BPS: '10',
});
require('../src/providers/llama').protocols = async () => [];
const H = require('../public/hl-core.js');
const hl = require('../src/providers/hyperliquid');
const env = require('../src/config/env');
const auto = require('../src/hyperliquid/auto');
const copy = require('../src/hyperliquid/copy');

const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'hyperliquid', `${name}.json`), 'utf8'));
const user = ethers.Wallet.createRandom();
const wallet = user.address.toLowerCase();
const leader = ethers.Wallet.createRandom().address.toLowerCase();
const DAY = 86400000;
const hlSigner = require('./helpers/hlSigner');

async function approval(action, signer = user) {
  const t = H.userTypedData(action);
  return { action, nonce: action.nonce, signature: H.wireSignature(await signer.signTypedData(t.domain, t.types, t.message)) };
}
/** The approval of the account's agent and the terms the same wallet signed for it, as the page sends them to grant. */
async function grantBody() {
  const until = Date.now() + 30 * DAY;
  const ap = await approval(H.approveAgentAction({ mainnet: false, signatureChainId: 42161, agentAddress: agent, name: auto.AGENT_NAME, validUntilMs: until, nonce: Date.now() }));
  return { approval: ap, terms: await hlSigner.signedTerms(user, { agent, validUntil: until, limits: LIMITS }), key_fee_usd: 3 };
}
const LIMITS = { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null };
/** A position as Hyperliquid's clearinghouseState gives it. */
const pos = (coin, szi, entryPx, lev = 3, pnl = '0') => ({ type: 'oneWay', position: { coin, szi: String(szi), entryPx: String(entryPx), positionValue: String(Math.abs(szi * entryPx)), unrealizedPnl: pnl, liquidationPx: null, marginUsed: '1', leverage: { type: 'isolated', value: lev }, maxLeverage: 40, cumFunding: { sinceOpen: '0' } } });

test('copy trading: following a trader, copying their opens and closes, and stopping', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  require('../src/admin/settings').reset();
  await require('../src/compliance/regions').set('hyperliquid', [], { wallet: '0xtest', reason: 'tests run from no country' });
  await require('../src/compliance/regions').set('hyperliquid_auto', [], { wallet: '0xtest', reason: 'tests run from no country' });
  await hlSigner.freshLedger(t); // the signing service's own records
  t.after(hlSigner.outsidePrices(() => fixture('metaAndAssetCtxs')));
  const { issueToken } = require('../src/auth/siwe');
  const server = require('../src/app').createApp().listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [wallet]);
  await giveAiCredits(db, acct.id); // the agent-key fee (hyperliquid/keyFee.js)
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${issueToken(acct)}` }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  // The stand-in Hyperliquid: the follower's and the trader's positions, and what's sent.
  const sent = [];
  const held = { [wallet]: [], [leader]: [pos('ETH', 2, 1800)] };
  let leaderDown = false;
  let builderApproved = 10;
  const fill = { totalSz: '0.0015', avgPx: '65400' };
  hl._reset();
  let onLeaderRead = null;
  hl.setTransport(async (p, body) => {
    if (p === '/exchange') {
      sent.push(body);
      // A close (reduce-only, not a trigger) closes the follower's position here, as Hyperliquid would.
      if (body.action.type === 'order' && body.action.orders.some(o => o.r && !o.t.trigger)) held[wallet] = [];
      if (body.action.type === 'order') return { status: 'ok', response: { type: 'order', data: { statuses: body.action.orders.map(o => (o.t.trigger ? { resting: { oid: 2 } } : { filled: { ...fill, oid: 1 } })) } } };
      return { status: 'ok', response: { type: 'default' } };
    }
    if (body.type === 'clearinghouseState') {
      if (body.user === leader && onLeaderRead) await onLeaderRead();
      if (body.user === leader && leaderDown) throw Object.assign(new Error('socket hang up'), { response: { status: 502 } });
      return { marginSummary: { accountValue: body.user === leader ? '25000' : '1000', totalMarginUsed: '0', totalNtlPos: '0' }, withdrawable: '1000', assetPositions: held[body.user] || [], time: Date.now() };
    }
    if (body.type === 'portfolio') return [['perpMonth', { accountValueHistory: [[1, '20000'], [2, '25000']], pnlHistory: [[1, '0.0'], [2, '4200.5']], vlm: '900000' }], ['perpAllTime', { accountValueHistory: [], pnlHistory: [[1, '0.0'], [2, '-310']], vlm: '5000000' }]];
    const v = { metaAndAssetCtxs: fixture('metaAndAssetCtxs'), frontendOpenOrders: [], userFills: [], userFillsByTime: [], extraAgents: [{ name: 'rektbull-auto', address: agent, validUntil: Date.now() + DAY }], userRole: body.user === agent ? { role: 'agent', data: { user: wallet } } : { role: 'missing' }, maxBuilderFee: builderApproved }[body.type];
    return v !== undefined ? v : hlSigner.answer(body, fixture('metaAndAssetCtxs'));
  });
  require('../src/hyperliquid/agentKeys').setClientForTests(fakeKms());
  t.after(() => require('../src/hyperliquid/agentKeys').setClientForTests(null));
  const FOLLOW = { leader, trade_usd: 100, max_leverage: 3, stop_loss_pct: 5 };
  const trades = async () => (await call('GET', '/v1/hyperliquid/copy')).body.trades;

  // What the page is told.
  const ov = (await call('GET', '/v1/hyperliquid/copy')).body;
  assert.equal(ov.enabled, true);
  assert.match(ov.enforced_by_rektbull, /not onchain/);
  assert.match(ov.market_risks, /only if you chose that risk when you signed your terms/);
  assert.match(ov.most_you_can_lose, /margin in your Hyperliquid account/);
  assert.match(ov.not_advice, /doesn't vet traders/);
  assert.deepEqual([ov.fee.decided.open_rate, ov.fee.decided.profit_close_rate], ['0.05%', '0.1%']);

  // A trader's results, by Hyperliquid's own figures, with their source.
  const prof = (await call('GET', `/v1/hyperliquid/copy/traders/${leader}`)).body;
  assert.equal(prof.results.month.pnl_usd, 4200.5); assert.equal(prof.results.all_time.pnl_usd, -310); assert.equal(prof.results.day, null);
  assert.equal(prof.positions[0].coin, 'ETH'); assert.equal(prof.source, hl.SOURCE);

  // Copy trading runs on automatic trading: a grant first, then RektBull's fees on decided trades approved.
  assert.equal((await call('POST', '/v1/hyperliquid/copy/follows', FOLLOW)).body.error, 'no_grant');
  agent = await agentKeyFor(acct);
  assert.equal((await call('POST', '/v1/hyperliquid/auto/grant', await grantBody())).status, 201);
  const unpaid = await call('POST', '/v1/hyperliquid/copy/follows', FOLLOW);
  assert.equal(unpaid.status, 409); assert.equal(unpaid.body.error, 'fee_not_approved');
  assert.match(unpaid.body.message, /0\.05% to open, 0\.1% to close at a profit, nothing at a loss/);
  assert.deepEqual(unpaid.body.fee, { builder: env.hlBuilderAddress, tenths_bps: 100, rate: '0.1%' }, 'the page is told what to ask the wallet for');
  builderApproved = 100;
  // The settings.
  assert.equal((await call('POST', '/v1/hyperliquid/copy/follows', { ...FOLLOW, leader: wallet })).status, 400, 'not your own account');
  assert.equal((await call('POST', '/v1/hyperliquid/copy/follows', { ...FOLLOW, trade_usd: 300 })).status, 400, 'over the grant\'s per-trade amount');
  assert.equal((await call('POST', '/v1/hyperliquid/copy/follows', { ...FOLLOW, max_leverage: 6 })).status, 400, 'over the grant\'s leverage');
  assert.equal((await call('POST', '/v1/hyperliquid/copy/follows', { ...FOLLOW, stop_loss_pct: 40 })).status, 400, 'a stop past liquidation');
  assert.equal((await call('POST', '/v1/hyperliquid/copy/follows', { ...FOLLOW, stop_loss_pct: undefined })).status, 400, 'every copy has a stop-loss');
  // Followed: what the trader holds already isn't copied.
  const f = await call('POST', '/v1/hyperliquid/copy/follows', FOLLOW);
  assert.equal(f.status, 201, JSON.stringify(f.body));
  assert.deepEqual(f.body.not_copied, ['long ETH']);
  assert.equal((await call('POST', '/v1/hyperliquid/copy/follows', FOLLOW)).body.error, 'already_following');
  await copy.watch(leader);
  assert.equal((await trades()).length, 0);

  // The trader opens a BTC long at 10x: the follower's copy is $100 at 3x (their cap), with their 5% stop,
  // a trade RektBull decides: 0.05% to open, the stop nothing.
  held[leader] = [pos('ETH', 2, 1800), pos('BTC', 0.5, 65300, 10)];
  await copy.watch(leader);
  let [tr] = await trades();
  assert.equal(tr.status, 'open'); assert.equal(tr.coin, 'BTC'); assert.equal(tr.side, 'long');
  let { rows: [intent] } = await db.query(`SELECT * FROM hl_auto_intents WHERE id = $1`, [tr.open_intent]);
  assert.deepEqual([intent.source, intent.side, Number(intent.size_usd), intent.leverage, Number(intent.stop_loss_pct), intent.follow_id], ['agent', 'long', 100, 3, 5, f.body.follow.id]);
  let n = sent.length;
  await auto.tick();
  const [lev, open, sl] = sent.slice(n);
  assert.deepEqual([lev.action.type, lev.action.leverage, lev.action.isCross], ['updateLeverage', 3, false]);
  assert.deepEqual(open.action.builder, { b: env.hlBuilderAddress, f: 50 });
  assert.equal(sl.action.orders[0].t.trigger.tpsl, 'sl'); assert.equal(sl.action.builder, undefined);
  held[wallet] = [pos('BTC', 0.0015, 65400, 3, '2.5')];

  // Seen again unchanged: nothing more.
  await copy.watch(leader);
  assert.equal((await trades()).length, 1);
  // A read that fails is never taken as a close.
  leaderDown = true;
  await copy.watch(leader);
  leaderDown = false;
  assert.equal((await trades())[0].status, 'open');
  assert.match((await db.query(`SELECT error FROM hl_copy_leaders WHERE leader = $1`, [leader])).rows[0].error, /didn't answer/);

  // The trader closes BTC: the copy is closed, at a profit, so 0.10%.
  held[leader] = [pos('ETH', 2, 1800)];
  await copy.watch(leader);
  [tr] = await trades();
  assert.equal(tr.status, 'closed'); assert.match(tr.reason, /trader closed/);
  n = sent.length;
  await auto.tick();
  assert.equal(sent.length, n + 1);
  assert.equal(sent.at(-1).action.orders[0].r, true);
  assert.deepEqual(sent.at(-1).action.builder, { b: env.hlBuilderAddress, f: 100 }, 'closed at a profit');
  held[wallet] = [];

  // The price has run past the limit since the trader's entry: not chased.
  held[leader] = [pos('ETH', 2, 1800), pos('SOL', 100, 70)]; // SOL's mark in the fixture is 71.919, 2.7% higher
  await copy.watch(leader);
  [tr] = await trades();
  assert.equal(tr.status, 'skipped'); assert.match(tr.reason, /moved 2\.74% against you since the trader's entry \(70\), more than 1%/);
  // A market where the follower holds a position copying didn't open: left alone.
  held[wallet] = [pos('ETH', 0.1, 1830)];
  held[leader] = [pos('ETH', -2, 1832.5), pos('SOL', 100, 70)];
  await copy.watch(leader);
  [tr] = await trades();
  assert.equal(tr.coin, 'ETH'); assert.equal(tr.status, 'skipped'); assert.match(tr.reason, /You hold a long in ETH that copying didn't open/);
  held[wallet] = [];

  // A flip: the trader's BTC long becomes a short. The copy's long is closed, then a short opened.
  held[leader] = [pos('BTC', 0.5, 65360, 2)];
  await copy.watch(leader);
  await auto.tick();
  held[wallet] = [pos('BTC', 0.0015, 65400, 2, '-1')];
  held[leader] = [pos('BTC', -0.5, 65370, 2)];
  await copy.watch(leader);
  const [short, long] = await trades();
  assert.deepEqual([long.side, long.status, short.side, short.status], ['long', 'closed', 'short', 'open']);
  n = sent.length;
  await auto.tick();
  const [closeLong] = sent.slice(n);
  assert.equal(closeLong.action.orders[0].r, true);
  assert.equal(closeLong.action.builder, undefined, 'closed at a loss: nothing');

  // Paused by RektBull: no new copies, but the trader's closes still go through.
  const services = require('../src/admin/services');
  await services.set('perps_copy', 'paused', { wallet: '0xadmin', reason: 'test' });
  held[wallet] = [pos('BTC', -0.0015, 65400, 2, '0')];
  held[leader] = [pos('BTC', -0.5, 65370, 2), pos('ETH', 1, 1832)];
  await copy.watch(leader);
  [tr] = await trades();
  assert.equal(tr.coin, 'ETH'); assert.match(tr.reason, /paused by RektBull/);
  assert.equal((await call('POST', '/v1/hyperliquid/copy/follows', { ...FOLLOW, leader: '0x' + '77'.repeat(20) })).status, 503, 'no new follows while paused');
  await services.set('perps_copy', 'on', { wallet: '0xadmin', reason: 'test' });

  // Stopping, and closing the copies: the user's own decision, so their own 0.01%.
  const stopped = await call('POST', `/v1/hyperliquid/copy/follows/${f.body.follow.id}/stop`, { close_positions: true });
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
  assert.equal(stopped.body.follow.status, 'stopped'); assert.equal(stopped.body.closes.length, 1);
  assert.equal(stopped.body.closes[0].intent.source, 'user');
  n = sent.length;
  await auto.tick();
  assert.deepEqual(sent.at(-1).action.builder, { b: env.hlBuilderAddress, f: 10 });
  assert.equal(sent.length, n + 1);
  // A stopped copy copies nothing more.
  held[leader] = [pos('BTC', -0.5, 65370, 2), pos('ETH', 1, 1832), pos('SOL', 10, 71.9)];
  const before = (await trades()).length;
  await copy.watch(leader);
  assert.equal((await trades()).length, before);

  // Copying ends with automatic trading.
  const f2 = await call('POST', '/v1/hyperliquid/copy/follows', FOLLOW);
  assert.equal(f2.status, 201, JSON.stringify(f2.body));

  // The trades feed (copyStream.js) saw the trader buy AVAX: they're read at once, the copy is queued, tied to how it was
  // seen and when the trade was, and sent at once, not at the next pass.
  await copy.watch(leader); // f2's starting point
  const tradeAt = Date.now() - 800;
  held[leader] = [...held[leader], pos('AVAX', 20, 7.18, 2)];
  // Another read of the trader under way: the feed's waits for it, then reads (that read may have started before the trade).
  // The other read's lease on the trader's row (lib/readLease.js), not a connection kept for the read (#203 review).
  await db.query(`UPDATE hl_copy_leaders SET reading_until = now() + interval '1 minute', reading_by = gen_random_uuid() WHERE leader = $1`, [leader]);
  assert.equal(await copy.watchOne(leader), false, 'one read of a trader at a time');
  const reading = copy.readNow(leader, new Map([['AVAX', tradeAt]]));
  await new Promise(r => setTimeout(r, 400));
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hl_copy_seen WHERE coin = 'AVAX'`)).rows[0].n, 0, 'not read while the other read holds the trader');
  await db.query('UPDATE hl_copy_leaders SET reading_until = NULL, reading_by = NULL WHERE leader = $1', [leader]);
  assert.equal(await reading, true);
  const { rows: [avax] } = await db.query(`SELECT t.status, t.open_intent, s.via, s.change, s.trade_at FROM hl_copy_trades t JOIN hl_copy_seen s ON s.id = t.open_seen WHERE t.follow_id = $1 AND t.coin = 'AVAX'`, [f2.body.follow.id]);
  assert.deepEqual([avax.status, avax.via, avax.change, +avax.trade_at], ['open', 'stream', 'open', tradeAt]);
  n = sent.length;
  assert.deepEqual(await auto.sendNow(), { sent: 1 });
  assert.ok(sent.length > n, 'sent at once');
  assert.equal((await db.query(`SELECT status FROM hl_auto_intents WHERE id = $1`, [avax.open_intent])).rows[0].status, 'done');
  // The delays: the feed's change, and the order it led to, timed from the trader's trade; the poll's counted.
  const d = await copy.delays();
  assert.equal(d.placed.orders, 1); assert.ok(d.placed.p50_s >= 0.8, JSON.stringify(d));
  // An order cancelled or refused here, before Hyperliquid answered, isn't an exchange's answer: not counted (#203 review).
  const { rows: [answered] } = await db.query('SELECT result FROM hl_auto_intents WHERE id = $1', [avax.open_intent]);
  await db.query(`UPDATE hl_auto_intents SET status = 'cancelled', result = NULL WHERE id = $1`, [avax.open_intent]);
  assert.equal((await copy.delays()).placed.orders, 0, 'a cancelled copy isn\'t timed');
  await db.query(`UPDATE hl_auto_intents SET status = 'done', result = $2 WHERE id = $1`, [avax.open_intent, JSON.stringify(answered.result)]);
  assert.equal(d.seen.find(x => x.via === 'stream').changes, 1);
  assert.ok(d.seen.find(x => x.via === 'poll').changes > 1);
  // A read whose lease lapsed while it ran (paused past it) and was taken by another read: it queues nothing and saves no
  // snapshot (lib/readLease.js, fence; #206 review). The next read copies the close.
  held[leader] = held[leader].filter(p => p.position.coin !== 'AVAX');
  onLeaderRead = () => db.query(`UPDATE hl_copy_leaders SET reading_until = now() + interval '1 minute', reading_by = gen_random_uuid() WHERE leader = $1`, [leader]);
  const closesBefore = (await db.query(`SELECT count(*)::int AS n FROM hl_auto_intents WHERE side = 'close'`)).rows[0].n;
  assert.equal(await copy.watchOne(leader), true);
  onLeaderRead = null;
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hl_auto_intents WHERE side = 'close'`)).rows[0].n, closesBefore, 'no close queued by a read that lost its lease');
  assert.equal((await db.query(`SELECT status FROM hl_copy_trades WHERE follow_id = $1 AND coin = 'AVAX'`, [f2.body.follow.id])).rows[0].status, 'open');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM hl_copy_leader_positions WHERE leader = $1 AND coin = 'AVAX'`, [leader])).rows[0].n, 1, 'its snapshot not saved');
  await db.query('UPDATE hl_copy_leaders SET reading_until = NULL, reading_by = NULL WHERE leader = $1', [leader]);
  assert.equal(await copy.watchOne(leader), true);
  assert.equal((await db.query(`SELECT status FROM hl_copy_trades WHERE follow_id = $1 AND coin = 'AVAX'`, [f2.body.follow.id])).rows[0].status, 'closed', 'copied by the next read');
  // A read that lost its lease doesn't close a copy without an order either: the copy it found with no position under it
  // may be one a newer read opened since (copy.closeCopy, #206 review).
  const { LeaseLost } = require('../src/lib/readLease');
  const lost = { fence: async () => { throw new LeaseLost('lease lost'); } };
  const { rows: [dogeCopy] } = await db.query(`INSERT INTO hl_copy_trades (id, follow_id, coin, side, leader_entry_px, status) VALUES (gen_random_uuid(), $1, 'DOGE', 'long', 0.2, 'open') RETURNING id`, [f2.body.follow.id]);
  const { rows: [f2row] } = await db.query(`SELECT f.*, a.wallet FROM hl_copy_follows f JOIN accounts a ON a.id = f.account_id WHERE f.id = $1`, [f2.body.follow.id]);
  await assert.rejects(copy.copyOpen(f2row, { coin: 'DOGE', side: 'long', entry_px: 0.2, leverage: 1 }, lost), LeaseLost);
  assert.equal((await db.query('SELECT status FROM hl_copy_trades WHERE id = $1', [dogeCopy.id])).rows[0].status, 'open');
  await copy.closeCopy({ fence: async () => {} }, dogeCopy.id, 'test');
  assert.equal((await db.query('SELECT status FROM hl_copy_trades WHERE id = $1', [dogeCopy.id])).rows[0].status, 'closed', 'closed under a live lease');
  await auto.sendNow();
  // Under the emergency stop, nothing is sent now (the pass cancels what's queued).
  const stops = require('../src/admin/stops');
  await stops.set('auto_trading', true, { wallet: '0xadmin', reason: 'test' });
  assert.deepEqual(await auto.sendNow(), { stopped: true });
  await stops.set('auto_trading', false, { wallet: '0xadmin', reason: 'test' });

  // The poll's pace (copy.tick): while the feed is live, a trader it has covered since their last read is read only at the
  // backstop's pace; one last read before the feed went live, at the poll's.
  const cache = require('../src/lib/cache');
  const STATE = 'hl:copy:stream:state';
  // The feed's state names each trader it covers, from the pass that took them in (#203 review).
  const feed = (since, taken = since) => cache.set(STATE, { written_at: new Date().toISOString(), live: true, live_since: new Date(Date.now() - since).toISOString(),
    covered: taken === null ? {} : { [leader]: new Date(Date.now() - taken).toISOString() } }, 40);
  const readAgo = async ago => {
    await db.query(`UPDATE hl_copy_leaders SET checked_at = now() - make_interval(secs => $2) WHERE leader = $1`, [leader, ago]);
    await copy.tick();
    return Number((await db.query(`SELECT extract(epoch FROM now() - checked_at) AS s FROM hl_copy_leaders WHERE leader = $1`, [leader])).rows[0].s);
  };
  await feed(60000);
  assert.ok(await readAgo(20) > 15, 'covered by the feed: not read 20 s on');
  assert.ok(await readAgo(40) < 5, 'past the backstop: read');
  await feed(5000);
  assert.ok(await readAgo(20) < 5, 'read before the feed went live: read at the poll\'s pace');
  await feed(60000, null);
  assert.ok(await readAgo(20) < 5, 'live, but not yet taken in by a pass (followed since): the poll\'s pace');
  await feed(60000, 5000);
  assert.ok(await readAgo(20) < 5, 'taken in only after their last read: the poll\'s pace');
  await cache.set(STATE, { written_at: new Date(Date.now() - 600000).toISOString(), live: true, live_since: new Date(Date.now() - 700000).toISOString() }, 40); // stale: the streaming instance stopped writing
  assert.ok(await readAgo(20) < 5, 'no feed: the poll\'s pace');

  await call('POST', '/v1/hyperliquid/auto/revoke', {});
  await copy.tick();
  const { body: after } = await call('GET', '/v1/hyperliquid/copy');
  assert.equal(after.follows[0].status, 'stopped'); assert.match(after.follows[0].stop_reason, /automatic-trading approval ended/);
});
