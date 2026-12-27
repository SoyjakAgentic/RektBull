/**
 * GMX traders (docs/WALLET_TRACKER.md, "GMX traders"): RektBull's board from GMX's indexer, computed as GMX's own
 * leaderboard computes it, and following traders: their positions read onchain (a failed read is never a close), opens
 * and closes as alerts, and one-tap copies the user's own wallet signs (never automatic). With a database when
 * TEST_DATABASE_URL is set. GMX's API, its indexer and Arbitrum are stand-ins (test/helpers/gmxChain.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const RECEIVER = '0x' + 'b1'.repeat(20);
Object.assign(process.env, { GMX_ENABLED: 'true', GMX_UI_FEE_RECEIVER: RECEIVER, GMX_UI_FEE_TENTHS_BPS: '10', JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '' });
delete process.env.GMX_MAX_LEVERAGE;
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];

const U = ethers.Wallet.createRandom().address.toLowerCase();
const L = ethers.Wallet.createRandom().address.toLowerCase(); // the trader followed
const { C, gmxApi, api, chainState, position, ETH_MARKET, BTC_MARKET, e30 } = require('./helpers/gmxChain').install({ U, RECEIVER });
const rankings = require('../src/gmx/rankings');
const E30 = 10n ** 30n;
const d30 = n => (BigInt(Math.round(n * 100)) * E30 / 100n).toString();
const fresh = () => { gmxApi._reset(); require('../src/lib/cache')._memory?.clear?.(); };

/* GMX's indexer: periodAccountStats per window (by its `from`), and the positions open now, a page at a time. */
const squid = { stats: () => [], open: [], calls: [], fail: null };
gmxApi.setSquidTransport(async (_url, body) => {
  squid.calls.push(body.variables);
  if (squid.fail) return { status: 200, data: { errors: [{ message: squid.fail }] } };
  if (body.query.includes('periodAccountStats')) return { status: 200, data: { data: { periodAccountStats: squid.stats(body.variables.from) } } };
  const { limit, offset } = body.variables;
  return { status: 200, data: { data: { positions: squid.open.slice(offset, offset + limit) } } };
});
const stat = (id, o = {}) => ({
  id, closedCount: 30, wins: 20, losses: 10, maxCapital: d30(10000), volume: d30(500000), realizedPnl: d30(3000), realizedFees: d30(200),
  realizedSwapFees: '0', realizedPriceImpact: d30(-50), realizedSwapImpact: '0', positiveFundingFeesUsd: d30(10), startUnrealizedPnl: '0', startUnrealizedFees: '0', ...o,
});

test('the board\'s windows start at 00:00 UTC, the 90-day one 89 days back (GMX\'s indexer allows under 90)', () => {
  const now = Date.UTC(2026, 11, 7, 15, 30) / 1000;
  const midnight = Date.UTC(2026, 11, 7) / 1000;
  assert.equal(rankings.fromFor('24h', now), midnight - 86400);
  assert.equal(rankings.fromFor('7d', now), midnight - 7 * 86400);
  assert.equal(rankings.fromFor('90d', now), midnight - 89 * 86400);
});

test('profit is GMX\'s leaderboard figure: realised and open now, less the start, after fees, impact and funding', () => {
  const s = stat('0x' + '01'.repeat(20), { startUnrealizedPnl: d30(500), startUnrealizedFees: d30(20) });
  const t = rankings.score(s, { pnl: BigInt(d30(800)), fees: BigInt(d30(30)) });
  // pnl 3000 + 800 - 500 = 3300; fees 200 + 30 - 20 = 210; 3300 - 210 - 0 - 50 + 0 + 10 = 3050
  assert.equal(t.profit_usd, 3050);
  assert.equal(t.return_pct, 30.5, 'over the most in at once ($10,000)');
  assert.equal(t.open_profit_usd, 300);
  assert.deepEqual([t.closed, t.wins, t.losses, t.win_rate_pct, t.no_losses], [30, 20, 10, 67, false]);
  // A loss held open counts: the same trader with $4,000 down in an open position has no profit.
  assert.ok(rankings.score(s, { pnl: -BigInt(d30(4000)), fees: 0n }).profit_usd < 0);
});

test('the boards: GMX\'s figures by stated rules, open positions read in full, "Consistent" across 7, 30 and 90 days', async () => {
  fresh();
  const a = '0x' + 'a1'.repeat(20); const b = '0x' + 'b2'.repeat(20); const c = '0x' + 'c3'.repeat(20); const d = '0x' + 'd4'.repeat(20);
  const day = rankings.fromFor('24h');
  squid.stats = from => [
    stat(a), // on every board
    stat(b, { realizedPnl: d30(9000), closedCount: from === day ? 1 : 30 }), // too few closed in 24 hours
    stat(c, { realizedPnl: d30(100), realizedFees: d30(200) }), // no profit after fees
    stat(d.toUpperCase().replace('0X', '0x'), { realizedPnl: d30(1000) }),
    { ...stat('not-an-address') },
  ];
  // 1,500 open positions over two pages; b is down $10,000 in one of them.
  squid.open = Array.from({ length: 1500 }, (_, i) => ({ account: i === 1400 ? b : '0x' + 'ee'.repeat(20), unrealizedPnl: i === 1400 ? (-10000n * E30).toString() : '0', unrealizedFees: '0' }));
  squid.calls.length = 0;
  const out = await rankings.read();
  assert.equal(squid.calls.filter(v => 'offset' in v).length, 2, 'both pages of open positions read');
  assert.ok(squid.calls.filter(v => 'from' in v).every(v => v.capital === (1000n * E30).toString()), 'the capital floor is asked of GMX\'s indexer');
  assert.deepEqual(out.boards['7d'].map(t => t.address), [a, d], 'b\'s open loss leaves it with none; c made nothing after fees');
  assert.deepEqual(out.boards['24h'].map(t => t.address), [a, d]);
  assert.deepEqual(out.boards['7d'][0].badges, ['consistent']);
  assert.equal(out.boards['7d'][0].rank, 1);
  assert.equal(rankings.leftOut({ max_capital_usd: 5000, closed: 1, profit_usd: 10 }, '24h'), 'fewer than 2 positions closed');

  fresh();
  if (process.env.DATABASE_URL) await require('../src/config/db').query(`DELETE FROM cache WHERE key = 'gmx:trader-boards'`).catch(() => {}); // a run before this one
  const board = await rankings.board('30d');
  assert.equal(board.traders[0].link, `https://app.gmx.io/#/traders/${a}?network=arbitrum&v=2`);
  assert.match(board.source, /GMX's indexer/);
  assert.ok(board.rules.some(r => /00:00 UTC/.test(r)));
});

test('an indexer that refuses says so: nothing is ranked from a failed read', async () => {
  fresh();
  squid.fail = 'from should be rounded to 00:00:00';
  try {
    await assert.rejects(rankings.read(), err => err.isGmx && /refused the query: from should be rounded/.test(err.message));
  } finally { squid.fail = null; }
});

test('following GMX traders: reads, alerts, one-tap copies and the routes', { skip: !process.env.TEST_DATABASE_URL && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  fresh();
  const copy = require('../src/gmx/copy');
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING *', [U]);
  const refused = async (p, code) => assert.rejects(p, err => { assert.equal(err.code, code, err.message); return true; });
  const due = () => db.query('UPDATE gmx_copy_leaders SET checked_at = NULL');
  const signals = async () => (await db.query('SELECT * FROM gmx_copy_signals ORDER BY id')).rows;
  const alerts = async () => (await db.query(`SELECT * FROM monitor_alerts WHERE kind = 'gmx_copy' ORDER BY id`)).rows;

  // Following: checked settings, never your own account.
  await refused(copy.follow(acct, { leader: U }), 'bad_request');
  await refused(copy.follow(acct, { leader: 'nope' }), 'bad_request');
  await refused(copy.follow(acct, { leader: L, max_leverage: 20, stop_loss_pct: 5 }), 'bad_request'); // 5% at 20× is past liquidation
  const { follow } = await copy.follow(acct, { leader: L, collateral_usdc: 20, max_leverage: 5, stop_loss_pct: 10, max_drift_pct: 1 });
  await refused(copy.follow(acct, { leader: L }), 'already_following');

  // The first read is the starting point: what the trader holds isn't a signal.
  const now = BigInt(Math.floor(Date.now() / 1000) + 5);
  chainState.accounts[L] = [position({ account: L, at: 1764000000n })];
  await copy.tick();
  assert.equal((await signals()).length, 0);

  // A failed read is never a close: one account refused, then the whole call.
  await due();
  chainState.failAccounts.add(L);
  await copy.tick();
  chainState.failAccounts.clear();
  await due();
  chainState.multicallFails = true;
  await copy.tick();
  chainState.multicallFails = false;
  assert.equal((await signals()).length, 0, 'nothing was read, so nothing changed');
  assert.match((await db.query('SELECT error FROM gmx_copy_leaders')).rows[0].error, /couldn't be read/);

  // The trader closes the ETH long and opens a 10× BTC short at $60,000: two signals, two alerts.
  await due();
  chainState.accounts[L] = [position({ account: L, market: BTC_MARKET, isLong: false, sizeUsd: 10000n * e30, tokens: 16666667n, collateral: 1000n * 10n ** 6n, at: now })];
  await copy.tick();
  const [closeSig, openSig] = await signals();
  assert.deepEqual([closeSig.kind, closeSig.symbol, closeSig.is_long, Number(closeSig.size_usd)], ['close', 'ETH', true, 1000]);
  assert.deepEqual([openSig.kind, openSig.symbol, openSig.is_long, Number(openSig.leverage)], ['open', 'BTC', false, 10]);
  assert.ok(Math.abs(Number(openSig.entry_price) - 60000) < 1);
  const raised = await alerts();
  assert.equal(raised.length, 2);
  assert.match(raised[1].title, /opened a short on BTC: \$10,000 at 10×/);
  assert.equal(raised[1].detail.link, `/gmx?signal=${openSig.id}#copy-card`);
  assert.ok((await signals()).every(x => x.alerted_at), 'each marked alerted');
  // Read again with nothing changed: no new signal, no alert twice.
  await due();
  await copy.tick();
  assert.equal((await signals()).length, 2);
  assert.equal((await alerts()).length, 2);
  // GMX's markets unread: a change isn't recorded as an untraded market, but left for the next read, then recorded.
  const btcHeld = chainState.accounts[L];
  chainState.accounts[L] = [...btcHeld, position({ account: L, at: now + 1n })];
  gmxApi._reset(); api.infoFails = true;
  await due();
  await copy.tick();
  assert.equal((await signals()).length, 2, 'nothing recorded while GMX\'s markets can\'t be read');
  assert.match((await db.query('SELECT error FROM gmx_copy_leaders')).rows[0].error, /markets couldn't be read/);
  gmxApi._reset(); api.infoFails = false;
  await due();
  await copy.tick();
  const ethOpen = (await signals()).at(-1);
  assert.deepEqual([ethOpen.kind, ethOpen.symbol, ethOpen.is_long], ['open', 'ETH', true]);
  chainState.accounts[L] = btcHeld;
  await due();
  await copy.tick();
  await db.query('DELETE FROM gmx_copy_signals WHERE id > $1', [openSig.id]);
  await db.query(`DELETE FROM monitor_alerts WHERE kind = 'gmx_copy' AND id > $1`, [raised[1].id]);
  // A signal recorded but not alerted (the worker stopped between the two) is alerted on the next pass, once.
  const { rows: [late] } = await db.query(
    `INSERT INTO gmx_copy_signals (leader, kind, market, symbol, collateral_token, is_long, size_usd, opened_at) VALUES ($1, 'close', $2, 'ETH', $3, false, 500, 1764000001) RETURNING id`,
    [L, ETH_MARKET, C.ADDRESSES.usdc]);
  await due();
  await copy.tick();
  await due();
  await copy.tick();
  assert.deepEqual((await alerts()).map(a => a.dedupe_key).filter(k => k === `gmxcopy:${late.id}`).length, 1, 'alerted once, on the next pass');
  await db.query('DELETE FROM monitor_alerts WHERE dedupe_key = $1', [`gmxcopy:${late.id}`]);
  await db.query('DELETE FROM gmx_copy_signals WHERE id = $1', [late.id]);

  // One tap on the open: the same market and side, the follow's collateral, the trader's leverage capped at 5×, the stop.
  chainState.allowance = 0n;
  const prep = await copy.prepare(acct, openSig.id);
  assert.equal(prep.calls.length, 2, 'an exact USDC approval, then the order');
  const steps = C.EXCHANGE_ROUTER.decodeFunctionData('multicall', prep.calls[1].data)[0].map(x => C.EXCHANGE_ROUTER.parseTransaction({ data: x }));
  const [inc, stop] = steps.filter(s => s.name === 'createOrder').map(s => s.args[0]);
  assert.deepEqual([inc.addresses.receiver.toLowerCase(), inc.addresses.market.toLowerCase(), inc.isLong, inc.addresses.uiFeeReceiver.toLowerCase()], [U, BTC_MARKET, false, RECEIVER]);
  assert.equal(inc.numbers.sizeDeltaUsd, 100n * e30, '20 USDC at 5×');
  assert.equal(stop.numbers.triggerPrice, 66000n * 10n ** 22n, 'a short\'s 10% stop, above the price');
  assert.deepEqual([prep.summary.leverage, prep.copy.trader_leverage, prep.copy.moved_pct], [5, 10, 0]);

  // The trader's leverage is read now, not the one recorded: they've since added collateral (5×).
  const btcShort = (collateral, collateralToken) => position({ account: L, market: BTC_MARKET, isLong: false, sizeUsd: 10000n * e30, tokens: 16666667n, collateral, collateralToken, at: now });
  chainState.accounts[L] = [btcShort(2000n * 10n ** 6n)];
  // A stop-loss GMX's liquidation would come first at 40× is refused (GX2-7: under 100 / 40 less GMX's minimum collateral
  // and fees); 1% is taken.
  await assert.rejects(copy.update(acct, follow.id, { max_leverage: 40, stop_loss_pct: 2 }), err => err.status === 400 && /under 1\.5 at up to 40×/.test(err.message));
  await copy.update(acct, follow.id, { max_leverage: 40, stop_loss_pct: 1 });
  assert.deepEqual([(await copy.prepare(acct, openSig.id)).copy.trader_leverage, (await copy.prepare(acct, openSig.id)).summary.leverage], [5, 5]);
  // A higher cap takes the trader's leverage, brought down to what GMX allows on BTC (25×, less RektBull's room: 22.5×).
  // There GMX liquidates within a 0.44% move (4% minimum collateral here), before any stop-loss: a copy with one is
  // refused, never sent with a stop-loss that can't be reached (GX2-7). Without one, it's prepared.
  chainState.accounts[L] = [btcShort(300n * 10n ** 6n)];
  await refused(copy.prepare(acct, openSig.id), 'stop_past_liquidation');
  await copy.update(acct, follow.id, { stop_loss_pct: null });
  assert.equal((await copy.prepare(acct, openSig.id)).summary.leverage, 22.5);
  // The stop-loss's room is worked out at the leverage the copy opens at, brought down to the market's (the #260
  // review): at a 10% minimum collateral factor, the trader's 33× is opened at 9×, where GMX liquidates after a 1.11%
  // move, so a 1% stop-loss is brought in to 0.61%, never refused for the 33× that isn't opened.
  const btcMcf = C.minCollateralFactorKey(BTC_MARKET);
  const wasMcf = chainState.uints[btcMcf];
  chainState.uints[btcMcf] = 10n ** 29n;
  try {
    await copy.update(acct, follow.id, { stop_loss_pct: 1 });
    const fitted = await copy.prepare(acct, openSig.id);
    assert.deepEqual([fitted.summary.leverage, fitted.copy.stop_loss_pct], [9, 0.61]);
  } finally { chainState.uints[btcMcf] = wasMcf; }
  // Checked again on the order builder's own read of GMX's settings (the #260 review): GMX raises BTC's minimum
  // collateral to 10% between the copy's read and the builder's, which still opens it at 5×, where GMX now liquidates
  // after a 9.5% move: the copy's 10% stop-loss would come too late, so it's refused, never sent.
  await copy.update(acct, follow.id, { max_leverage: 5, stop_loss_pct: 10 });
  const gmxChain = require('../src/gmx/chain');
  const settings = gmxChain.settings;
  let reads = 0;
  gmxChain.settings = async (...a) => { const r = await settings.apply(gmxChain, a); if (++reads === 1) chainState.uints[btcMcf] = 10n ** 29n; return r; };
  try {
    await refused(copy.prepare(acct, openSig.id), 'stop_past_liquidation');
  } finally { gmxChain.settings = settings; chainState.uints[btcMcf] = wasMcf; }
  assert.equal((await copy.prepare(acct, openSig.id)).copy.stop_loss_pct, 10, 'with no change between the reads, it\'s prepared');
  await copy.update(acct, follow.id, { max_leverage: 40, stop_loss_pct: null });
  chainState.accounts[L] = [btcShort(1000n * 10n ** 6n)];

  // Read again before preparing: a trader who has closed (not yet read by the worker) isn't copied, nor one unread.
  chainState.accounts[L] = [];
  await refused(copy.prepare(acct, openSig.id), 'trader_closed');
  chainState.accounts[L] = [btcShort(1000n * 10n ** 6n)];
  chainState.failAccounts.add(L);
  await refused(copy.prepare(acct, openSig.id), 'trader_unread');
  chainState.failAccounts.clear();
  // A leverage that can't be worked out is refused, never taken as the follow's cap.
  const ODD = '0x' + '77'.repeat(20);
  const { rows: [odd] } = await db.query(
    `INSERT INTO gmx_copy_signals (leader, kind, market, symbol, collateral_token, is_long, size_usd, entry_price, leverage, opened_at) VALUES ($1, 'open', $2, 'BTC', $3, false, 10000, 60000, NULL, $4) RETURNING *`,
    [L, BTC_MARKET, ODD, Number(now)]);
  chainState.accounts[L] = [btcShort(1000n * 10n ** 6n), btcShort(1000n * 10n ** 18n, ODD)];
  await refused(copy.prepare(acct, odd.id), 'no_leverage');
  // An open from before the user followed isn't alerted, listed as copyable, or copied.
  await db.query('UPDATE gmx_copy_signals SET leverage = 10, opened_at = 1764000000 WHERE id = $1', [odd.id]);
  await refused(copy.prepare(acct, odd.id), 'before_follow');
  assert.equal((await copy.overview(acct)).signals.find(x => x.id === Number(odd.id) || x.id === odd.id).copyable, false);
  await db.query('DELETE FROM gmx_copy_signals WHERE id = $1', [odd.id]);
  chainState.accounts[L] = [btcShort(1000n * 10n ** 6n)];

  // Not chased: a short entered at $61,000 is 1.64% ahead at $60,000, so a copy now would enter that much worse. The
  // other way (the price above the trader's entry) is a better entry for the copier, and is copied.
  await db.query('UPDATE gmx_copy_signals SET entry_price = 61000 WHERE id = $1', [openSig.id]);
  await refused(copy.prepare(acct, openSig.id), 'moved');
  await db.query('UPDATE gmx_copy_signals SET entry_price = 59000 WHERE id = $1', [openSig.id]);
  assert.equal((await copy.prepare(acct, openSig.id)).copy.moved_pct, -1.69);
  await db.query('UPDATE gmx_copy_signals SET entry_price = 60000 WHERE id = $1', [openSig.id]);

  // Only a follower copies; an hour on, or once the trader has closed it, it isn't offered.
  const { rows: [other] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING *', [ethers.Wallet.createRandom().address.toLowerCase()]);
  await refused(copy.prepare(other, openSig.id), 'not_following');
  await db.query(`UPDATE gmx_copy_signals SET seen_at = now() - interval '61 minutes' WHERE id = $1`, [openSig.id]);
  await refused(copy.prepare(acct, openSig.id), 'too_old');
  await db.query('UPDATE gmx_copy_signals SET seen_at = now() WHERE id = $1', [openSig.id]);

  // The close: closes the user's own ETH long, if they hold one.
  await refused(copy.prepare(acct, closeSig.id), 'no_position');
  chainState.positions = [position()];
  const close = await copy.prepare(acct, closeSig.id);
  assert.deepEqual([close.summary.action, close.summary.symbol, close.summary.side, close.summary.percent], ['close', 'ETH', 'long', 100]);
  chainState.positions = [];

  // The routes: no country here, so GMX's region list refuses copying an open; copying a close goes through.
  const server = require('../src/app').createApp().listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { 'content-type': 'application/json', authorization: `Bearer ${require('../src/auth/siwe').issueToken(acct)}` };
  const post = (path, body = {}) => fetch(base + path, { method: 'POST', headers: auth, body: JSON.stringify(body) });
  chainState.positions = [position()];
  assert.equal((await post(`/v1/gmx/copy/signals/${openSig.id}/order`)).status, 451);
  assert.equal((await post(`/v1/gmx/copy/signals/${closeSig.id}/order`)).status, 200);
  await require('../src/compliance/regions').set('gmx', [], { wallet: '0xtest', reason: 'tests run from no country' });
  assert.equal((await post(`/v1/gmx/copy/signals/${openSig.id}/order`)).status, 200);
  // Paused: no copy of an open and no new follow; a close, the page and stopping still work.
  await require('../src/admin/services').set('gmx_copy', 'paused', { wallet: '0xtest', reason: 'test' });
  assert.equal((await post(`/v1/gmx/copy/signals/${openSig.id}/order`)).status, 503);
  assert.equal((await post(`/v1/gmx/copy/signals/${closeSig.id}/order`)).status, 200);
  assert.equal((await post('/v1/gmx/copy/follows', { leader: ethers.Wallet.createRandom().address })).status, 503);
  const page = await (await fetch(base + '/v1/gmx/copy', { headers: auth })).json();
  assert.deepEqual(page.signals.map(s => [s.kind, s.copyable]), [['open', true], ['close', true]]);
  assert.match(page.never_automatic, /Nothing is copied for you unless you choose to copy a trader automatically/);
  assert.equal((await post(`/v1/gmx/copy/follows/${follow.id}/stop`)).status, 200);
  assert.equal((await post(`/v1/gmx/copy/signals/${closeSig.id}/order`)).status, 403, 'stopped: no longer a follower');
  chainState.positions = [];

  // The board on All venues, in dollars, linking to the GMX page.
  fresh();
  squid.stats = () => [stat('0x' + 'a1'.repeat(20))];
  squid.open = [];
  const all = await require('../src/services/allVenues').board('7d');
  const g = all.wallets.find(w => w.venue === 'GMX');
  assert.deepEqual([g.address, g.profit_usd, g.count_of, g.action, g.chain], ['0x' + 'a1'.repeat(20), 2760, 'positions', 'gmx', 'arbitrum']);
  assert.deepEqual(all.venues.find(v => v.venue === 'GMX'), { venue: 'GMX', wallets: 1 });
});
