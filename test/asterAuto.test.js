/**
 * Automatic trading on Aster (aster/auto.js) and copying Hyperliquid traders onto Aster (aster/copy.js), against
 * Postgres (TEST_DATABASE_URL), with stand-ins for Aster and Hyperliquid that record what they're sent.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
const agentKey = ethers.Wallet.createRandom();
const BUILDER = '0x' + 'b1'.repeat(20);
const IPS = '203.0.113.7,198.51.100.0/24';
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', PUBLIC_URL: 'https://rektbull.test', DATABASE_URL: DB || '',
  ASTER_ENABLED: 'true', ASTER_AUTO_ENABLED: 'true', ASTER_AGENT_ADDRESS: agentKey.address, ASTER_AGENT_IP_WHITELIST: IPS,
  ASTER_BUILDER_ADDRESS: BUILDER, ASTER_BUILDER_FEE_RATE: '0.0001', HL_COPY_ENABLED: 'true', HL_NETWORK: 'testnet',
});
for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];
const A = require('../public/aster-core.js');

const user = ethers.Wallet.createRandom();
const wallet = user.address.toLowerCase();
const leader = ethers.Wallet.createRandom().address.toLowerCase();
const DAY = 86400000;
const userSigned = async (primary, params, by = user) => {
  const r = A.userRequest(primary, params, { user: wallet });
  return A.userBody(r.params, await by.signTypedData(r.typed.domain, r.typed.types, r.typed.message));
};
const form = s => Object.fromEntries(String(s).split('&').map(p => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]));
const hlPos = (coin, szi, entryPx) => ({ type: 'oneWay', position: { coin, szi: String(szi), entryPx: String(entryPx), positionValue: String(Math.abs(szi * entryPx)), unrealizedPnl: '0', liquidationPx: null, marginUsed: '1', leverage: { type: 'isolated', value: 3 }, maxLeverage: 40, cumFunding: { sinceOpen: '0' } } });

test('Aster automatic trading: the grant, the checks before each order, the fees, copying, stopping', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  require('../src/admin/settings').reset();
  const regions = require('../src/compliance/regions');
  for (const v of ['aster', 'aster_auto']) await regions.set(v, [], { wallet: '0xtest', reason: 'tests run from no country' });
  const auto = require('../src/aster/auto');
  const copy = require('../src/hyperliquid/copy');
  auto.setSignerForTests(agentKey);
  t.after(() => auto.setSignerForTests(null));

  // The stand-in Aster: market data, what's approved, the account's positions, and everything sent.
  const sent = [];
  let builders = [];
  const positions = {};
  let index = { BTCUSDT: 65000, ETHUSDT: 3000 };
  let pnl = '5';
  let onPath = null; // { path, fn }: fn runs once, as the worker calls that path for THINUSDT
  const aster = require('../src/providers/aster');
  aster._reset();
  aster.setTransport(async ({ method, path, query, body }) => {
    const ok = data => ({ status: 200, data });
    if (path === '/fapi/v3/exchangeInfo') {
      const s = (symbol, base) => ({ symbol, baseAsset: base, quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING', filters: [{ filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' }, { filterType: 'MARKET_LOT_SIZE', stepSize: '0.001' }, { filterType: 'PRICE_FILTER', tickSize: '0.1' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] });
      return ok({ symbols: [s('BTCUSDT', 'BTC'), s('ETHUSDT', 'ETH'), s('THINUSDT', 'THIN')] });
    }
    if (path === '/fapi/v3/ticker/24hr') return ok([{ symbol: 'BTCUSDT', quoteVolume: '900000000' }, { symbol: 'ETHUSDT', quoteVolume: '500000000' }, { symbol: 'THINUSDT', quoteVolume: '1000' }]);
    if (path === '/fapi/v3/premiumIndex') return ok([{ symbol: 'BTCUSDT', markPrice: '65000', indexPrice: String(index.BTCUSDT) }, { symbol: 'ETHUSDT', markPrice: '3000', indexPrice: String(index.ETHUSDT) }, { symbol: 'THINUSDT', markPrice: '1', indexPrice: '1' }]);
    const p = form(query || body);
    sent.push({ method, path, p, signed: query || body });
    if (path === '/fapi/v3/builder') return ok(builders);
    if (onPath && path === onPath.path && p.symbol === 'THINUSDT') { const f = onPath.fn; onPath = null; await f(); }
    if (path === '/fapi/v3/positionRisk') return ok(Object.values(positions).filter(x => !p.symbol || x.symbol === p.symbol));
    if (path === '/fapi/v3/userTrades') return ok([]); // the user made no trades of their own
    if (path === '/fapi/v3/marginType') return { status: 400, data: { code: -4046, msg: 'No need to change margin type.' } };
    if (path === '/fapi/v3/order' && method === 'DELETE') return ok({ orderId: Number(p.orderId), symbol: p.symbol, status: 'CANCELED' });
    if (path === '/fapi/v3/order') {
      const qty = Number(p.quantity);
      if (p.type === 'LIMIT') {
        if (p.reduceOnly === 'true') delete positions[p.symbol];
        else positions[p.symbol] = { symbol: p.symbol, positionAmt: String(p.side === 'BUY' ? qty : -qty), marginType: 'isolated', leverage: '3', unRealizedProfit: pnl };
        return ok({ orderId: sent.length, symbol: p.symbol, side: p.side, executedQty: p.quantity, avgPrice: { BTCUSDT: '65000', THINUSDT: '1' }[p.symbol] || '3000', status: 'FILLED' });
      }
      return ok({ orderId: sent.length, status: 'NEW' });
    }
    return ok({ code: 200, msg: 'success' });
  });
  const lastOrders = n => sent.filter(s => s.path === '/fapi/v3/order' && s.method === 'POST').slice(-n).map(s => s.p);

  // The stand-in Hyperliquid, for the trader being copied.
  const hl = require('../src/providers/hyperliquid');
  hl._reset();
  const held = { [leader]: [hlPos('ETH', 2, 3000)] };
  // As Hyperliquid answers: a HIP-3 dex's positions (xyz:...) only when that dex is asked for, and xyz listed in USDC.
  const XYZ = [{ universe: [{ name: 'xyz:TSLA', szDecimals: 3, maxLeverage: 10 }], collateralToken: 0 }, [{ markPx: '400', oraclePx: '400' }]];
  hl.setTransport(async (_p, b) => {
    if (b.type === 'clearinghouseState') return { marginSummary: { accountValue: '1000' }, assetPositions: (held[b.user] || []).filter(x => (x.position.coin.split(':')[1] ? x.position.coin.split(':')[0] : '') === (b.dex || '')) };
    if (b.type === 'perpDexs') return [null, { name: 'xyz', fullName: 'XYZ', deployer: '0x1' }];
    if (b.type === 'metaAndAssetCtxs' && b.dex === 'xyz') return XYZ;
    return null;
  });

  const { issueToken } = require('../src/auth/siwe');
  const server = require('../src/app').createApp().listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [wallet]);
  const call = async (method, p, b) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${issueToken(acct)}` }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const tick = async () => { await auto.tick(); };
  const intents = async () => (await call('GET', '/v1/aster/auto')).body.intents;

  // What the page is told: what Aster enforces (and the IP lock), what RektBull enforces (not onchain), the most you can lose.
  const ov = (await call('GET', '/v1/aster/auto')).body;
  assert.deepEqual([ov.enabled, ov.agent_address, ov.ip_whitelist, ov.max_days], [true, agentKey.address.toLowerCase(), IPS, 30]);
  assert.match(ov.enforced_by_aster, /never withdraw.*only from RektBull's trade service's own addresses \(203\.0\.113\.7,198\.51\.100\.0\/24\)/);
  assert.match(ov.enforced_by_rektbull, /not onchain and not by Aster/);
  assert.match(ov.most_you_can_lose, /margin in your Aster account\..* Trading is risky: only use money you can afford to lose\.$/);
  assert.deepEqual([ov.fee.decided.open_rate, ov.fee.decided.profit_close_rate, ov.fee.own_orders_rate], ['0.0005', '0.001', '0.0001']);

  // The grant: RektBull's key only through it, locked to the trade service's addresses, at most 30 days.
  const agentParams = over => ({ ...A.approveAgentParams({ agentAddress: agentKey.address, expired: Date.now() + 30 * DAY - 60000, name: A.AUTO_AGENT_NAME, ipWhitelist: IPS }), ...over });
  const LIMITS = { max_trade_usd: 200, max_day_usd: 300, max_leverage: 5, markets: null };
  assert.equal((await call('POST', '/v1/aster/relay', { action: 'approveAgent', signed: await userSigned('ApproveAgent', agentParams()) })).body.error, 'use_auto_grant', 'not from the manual page');
  assert.equal((await call('POST', '/v1/aster/auto/grant', { limits: LIMITS, signed: await userSigned('ApproveAgent', agentParams({ ipWhitelist: '' })) })).body.error, 'ip_lock_required');
  assert.equal((await call('POST', '/v1/aster/auto/grant', { limits: LIMITS, signed: await userSigned('ApproveAgent', agentParams({ ipWhitelist: '1.2.3.4' })) })).body.error, 'ip_lock_required');
  assert.equal((await call('POST', '/v1/aster/auto/grant', { limits: LIMITS, signed: await userSigned('ApproveAgent', agentParams({ expired: Date.now() + 40 * DAY })) })).body.error, 'agent_too_long');
  assert.equal((await call('POST', '/v1/aster/auto/grant', { limits: LIMITS, signed: await userSigned('ApproveAgent', agentParams({ canWithdraw: true })) })).body.error, 'agent_too_broad');
  assert.equal((await call('POST', '/v1/aster/auto/grant', { limits: { ...LIMITS, max_leverage: 50 }, signed: await userSigned('ApproveAgent', agentParams()) })).status, 400, 'over the leverage cap');
  const g = await call('POST', '/v1/aster/auto/grant', { limits: LIMITS, signed: await userSigned('ApproveAgent', agentParams()) });
  assert.equal(g.status, 201);
  assert.deepEqual([g.body.ip_whitelist, g.body.max_trade_usd], [IPS, 200]);
  assert.equal(sent.at(-1).path, '/fapi/v3/approveAgent');
  assert.deepEqual([sent.at(-1).p.canWithdraw, sent.at(-1).p.ipWhitelist, sent.at(-1).p.agentName], ['false', IPS, 'rektbull-auto']);

  // Queueing: the limits, deep markets only.
  assert.equal((await call('POST', '/v1/aster/auto/orders', { symbol: 'BTCUSDT', side: 'long', size_usd: 250, leverage: 3 })).body.error, 'over_trade_limit');
  assert.equal((await call('POST', '/v1/aster/auto/orders', { symbol: 'THINUSDT', side: 'long', size_usd: 50, leverage: 3 })).body.error, 'market_not_deep');
  assert.equal((await call('POST', '/v1/aster/auto/orders', { symbol: 'BTCUSDT', side: 'long', size_usd: 100, leverage: 9 })).body.error, 'over_leverage');

  // An order the user queues needs their own rate approved; then it's sent as a limit IOC near the mark, isolated.
  assert.equal((await call('POST', '/v1/aster/auto/orders', { symbol: 'BTCUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 })).status, 201);
  await tick();
  assert.match((await intents())[0].error, /0\.01% fee isn't approved on this Aster account/);
  builders = [{ builderAddress: BUILDER, maxFeeRate: '0.0001' }];
  await call('POST', '/v1/aster/auto/orders', { symbol: 'BTCUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await tick();
  const [entry, stop] = lastOrders(2);
  assert.deepEqual([entry.type, entry.timeInForce, entry.side, entry.quantity, entry.price, entry.builder, entry.feeRate], ['LIMIT', 'IOC', 'BUY', '0.001', '65325', BUILDER, '0.0001'], 'within 0.5% of the mark, at the user\'s own rate');
  assert.deepEqual([stop.type, stop.reduceOnly, stop.stopPrice, stop.builder], ['STOP_MARKET', 'true', '61750', undefined], 'its stop: reduce-only, no fee');
  assert.equal(entry.user, wallet); assert.equal(entry.signer, agentKey.address.toLowerCase());
  const s = sent.find(x => x.p === entry).signed;
  const [msg, sig] = s.split('&signature=');
  const td = A.agentTypedData(msg);
  assert.equal(ethers.verifyTypedData(td.domain, td.types, td.message, sig), agentKey.address, 'signed by RektBull\'s key');
  const { rows: logged } = await db.query(`SELECT count(*)::int AS n FROM key_signatures WHERE signer = $1`, [agentKey.address.toLowerCase()]);
  assert.ok(logged[0].n >= 5, 'every signature logged first');
  assert.ok(sent.some(x => x.path === '/fapi/v3/leverage' && x.p.leverage === '3'));

  // Refused before signing: the mark and index apart; a blocked place; holding the other side.
  index = { ...index, ETHUSDT: 2900 };
  await call('POST', '/v1/aster/auto/orders', { symbol: 'ETHUSDT', side: 'long', size_usd: 50, leverage: 2 });
  await tick();
  assert.match((await intents())[0].error, /mark price \(3000\) and index price \(2900\) are more than 0\.5% apart/);
  index = { ...index, ETHUSDT: 3000 };
  await db.query(`UPDATE aster_auto_grants SET country = 'US'`);
  await regions.set('aster_auto', ['US'], { wallet: '0xtest', reason: 'test' });
  await auto.queue({ id: acct.id, wallet }, { symbol: 'ETHUSDT', side: 'long', size_usd: 50, leverage: 2 }); // as copy trading queues: the route itself refuses a request from an unknown country
  await tick();
  assert.match((await intents())[0].error, /^Not opened: .*closing positions still works/);
  await regions.set('aster_auto', [], { wallet: '0xtest', reason: 'test' });
  await db.query(`UPDATE aster_auto_grants SET country = NULL`);
  await call('POST', '/v1/aster/auto/orders', { symbol: 'BTCUSDT', side: 'short', size_usd: 50, leverage: 2 });
  await tick();
  assert.match((await intents())[0].error, /You hold a long in BTCUSDT/);

  // The user's own close: their rate, reduce-only.
  await call('POST', '/v1/aster/auto/orders', { symbol: 'BTCUSDT', side: 'close' });
  await tick();
  const [cl] = lastOrders(1);
  assert.deepEqual([cl.side, cl.reduceOnly, cl.feeRate], ['SELL', 'true', '0.0001']);

  // Copying a Hyperliquid trader onto Aster: needs RektBull's fees on decided trades approved.
  const FOLLOW = { leader, trade_usd: 100, max_leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 };
  const unpaid = await call('POST', '/v1/aster/copy', FOLLOW);
  assert.equal(unpaid.body.error, 'fee_not_approved');
  assert.match(unpaid.body.message, /0\.05% to open, 0\.1% to close at a profit, nothing at a loss/);
  // Raising the approval is UpdateBuilder, carried at RektBull's highest rate only.
  assert.equal((await call('POST', '/v1/aster/relay', { action: 'updateBuilder', signed: await userSigned('UpdateBuilder', A.updateBuilderParams({ builder: BUILDER, maxFeeRate: '0.001' })) })).status, 200);
  assert.equal((await call('POST', '/v1/aster/relay', { action: 'updateBuilder', signed: await userSigned('UpdateBuilder', A.updateBuilderParams({ builder: BUILDER, maxFeeRate: '0.0005' })) })).body.error, 'wrong_builder');
  builders = [{ builderAddress: BUILDER, maxFeeRate: '0.001' }];
  const f = await call('POST', '/v1/aster/copy', FOLLOW);
  assert.equal(f.status, 201);
  assert.equal(f.body.follow.venue, 'aster');
  assert.deepEqual(f.body.not_copied, ['long ETH'], 'what they hold already isn\'t copied');
  const ovc = (await call('GET', '/v1/aster/copy')).body;
  assert.match(ovc.markets, /USDT perpetual on Aster/);
  assert.equal((await call('GET', '/v1/hyperliquid/copy')).body.follows?.length ?? 0, 0, 'the Hyperliquid page lists only its own copies');

  // The trader opens BTC: a copy on Aster, RektBull's open rate, its stop (no fee) and take-profit (the profit rate).
  held[leader] = [hlPos('ETH', 2, 3000), hlPos('BTC', 0.1, 65000)];
  await copy.watch(leader);
  await tick();
  const [o, sl, tp] = lastOrders(3);
  assert.deepEqual([o.symbol, o.side, o.timeInForce, o.feeRate], ['BTCUSDT', 'BUY', 'IOC', '0.0005']);
  assert.deepEqual([sl.type, sl.feeRate, tp.type, tp.feeRate, tp.reduceOnly], ['STOP_MARKET', undefined, 'TAKE_PROFIT_MARKET', '0.001', 'true']);
  assert.equal((await intents())[0].source, 'agent');
  // A coin with no Aster perp (a HIP-3 market) isn't copied.
  held[leader] = [...held[leader], hlPos('xyz:TSLA', 1, 400)];
  await copy.watch(leader);
  assert.match((await call('GET', '/v1/aster/copy')).body.trades.find(x => x.coin === 'xyz:TSLA').reason, /no USDT perpetual on Aster/);

  // The trader closes BTC: the copy closes, at a profit, so with the profit rate.
  held[leader] = [hlPos('ETH', 2, 3000)];
  await copy.watch(leader);
  await tick();
  const [close1] = lastOrders(1);
  assert.deepEqual([close1.side, close1.reduceOnly, close1.feeRate], ['SELL', 'true', '0.001']);
  // Then the copy's own stop-loss and take-profit are cancelled.
  const cancelled = sent.filter(x => x.path === '/fapi/v3/order' && x.method === 'DELETE').slice(-2).map(x => x.p.orderId);
  assert.equal(cancelled.length, 2);
  assert.equal((await intents()).find(i => i.side === 'close').error, null);
  // At a loss: nothing.
  pnl = '-5';
  held[leader] = [hlPos('ETH', 2, 3000), hlPos('BTC', 0.1, 65000)];
  await copy.watch(leader); await tick();
  held[leader] = [hlPos('ETH', 2, 3000)];
  await copy.watch(leader); await tick();
  const [close2] = lastOrders(1);
  assert.deepEqual([close2.reduceOnly, close2.feeRate], ['true', undefined], 'a close at a loss carries no fee');
  // A copy opened in another wallet's Aster account (an earlier grant) is never closed, sized or read back through this one.
  held[leader] = [hlPos('ETH', 2, 3000), hlPos('BTC', 0.1, 65000)];
  await copy.watch(leader); await tick();
  const { rows: [opening] } = await db.query(`SELECT id, grant_id FROM aster_auto_intents WHERE account_id = $1 AND side = 'long' AND symbol = 'BTCUSDT' ORDER BY created_at DESC LIMIT 1`, [acct.id]);
  const otherGrant = require('node:crypto').randomUUID();
  await db.query(`INSERT INTO aster_auto_grants (id, account_id, wallet, agent_address, ip_whitelist, valid_until, max_trade_usd, max_day_usd, max_leverage, markets, opt_ins, country, status)
    SELECT $2, account_id, '0x00000000000000000000000000000000000000aa', agent_address, ip_whitelist, valid_until, max_trade_usd, max_day_usd, max_leverage, markets, opt_ins, country, 'revoked' FROM aster_auto_grants WHERE id = $1`, [opening.grant_id, otherGrant]);
  await db.query(`UPDATE aster_auto_intents SET grant_id = $2 WHERE id = $1`, [opening.id, otherGrant]);
  const before = sent.length;
  held[leader] = [hlPos('ETH', 2, 3000)];
  await copy.watch(leader); await tick();
  assert.equal(sent.slice(before).filter(x => x.path === '/fapi/v3/order').length, 0, 'no order and no read of the opening through this wallet');
  assert.match((await intents()).find(i => i.side === 'close').error, /opened in 0x0+aa's Aster account/);
  await db.query(`UPDATE aster_auto_intents SET grant_id = $2, created_at = now() - interval '25 hours' WHERE id = $1`, [opening.id, opening.grant_id]); // out of the day's limit for the tests below

  // The page can't use RektBull's automatic rates.
  const pageKey = ethers.Wallet.createRandom();
  const fromPage = await A.signAgent(pageKey, { symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '0.001', builder: BUILDER, feeRate: '0.0005' }, { user: wallet });
  assert.equal((await call('POST', '/v1/aster/relay', { action: 'order', signed: fromPage })).body.error, 'wrong_builder');

  // Stopping: never blocked; with the wallet's removal, Aster drops RektBull's key too; copies stop with the grant.
  await call('POST', '/v1/aster/auto/orders', { symbol: 'BTCUSDT', side: 'long', size_usd: 50, leverage: 2 });
  const r = await call('POST', '/v1/aster/auto/revoke', { signed: await userSigned('DelAgent', A.delAgentParams({ agentAddress: agentKey.address })) });
  assert.deepEqual([r.body.revoked, r.body.on_aster], [true, 'RektBull\'s key is removed from your Aster account.']);
  assert.deepEqual([sent.at(-1).method, sent.at(-1).path], ['DELETE', '/fapi/v3/agent']);
  assert.equal((await intents())[0].status, 'cancelled', 'what was queued is cancelled');
  await copy.tick();
  assert.equal((await call('GET', '/v1/aster/copy')).body.follows[0].status, 'stopped');
  assert.equal((await call('POST', '/v1/aster/auto/orders', { symbol: 'BTCUSDT', side: 'long', size_usd: 50, leverage: 2 })).body.error, 'no_grant');

  // Thin markets: a market risk the user opts into, after accepting its notice; a market Aster doesn't list, for no one.
  assert.match(ov.opt_ins.thin.notice, /less than \$5,000,000 in 24 hours.*within 0\.5% of Aster's mark price/);
  const grantWith = async limits => call('POST', '/v1/aster/auto/grant', { limits, signed: await userSigned('ApproveAgent', agentParams()) });
  assert.equal((await grantWith({ ...LIMITS, opt_ins: ['thin'] })).body.error, 'not_accepted', 'the notice must be accepted');
  assert.equal((await grantWith({ ...LIMITS, opt_ins: ['no_limits'], accept_risks: true })).status, 400, 'only the risks the page lists');
  const g2 = await grantWith({ ...LIMITS, max_day_usd: 1000, opt_ins: ['thin', 'thin'], accept_risks: true });
  assert.equal(g2.status, 201);
  assert.deepEqual(g2.body.opt_ins, ['thin']);
  assert.equal((await call('POST', '/v1/aster/auto/orders', { symbol: 'NOPEUSDT', side: 'long', size_usd: 50, leverage: 2 })).body.error, 'market_not_deep', 'not listed: for no one');
  assert.equal((await call('POST', '/v1/aster/auto/orders', { symbol: 'THINUSDT', side: 'long', size_usd: 50, leverage: 2 })).status, 201);
  await tick();
  assert.equal((await intents())[0].error, null);
  assert.equal(lastOrders(1)[0].symbol, 'THINUSDT', 'opened, as for any market: IOC within the band of the mark');
  // Checked again before signing, against the grant as it is then.
  assert.equal((await call('POST', '/v1/aster/auto/orders', { symbol: 'THINUSDT', side: 'long', size_usd: 50, leverage: 2 })).status, 201);
  await db.query(`UPDATE aster_auto_grants SET opt_ins = '{}' WHERE status = 'active'`);
  await tick();
  assert.match((await intents())[0].error, /^Not opened: .*THINUSDT.*haven't opted into thin markets/);

  // Changed while the key is on, without approving it again: turning one on needs the notice accepted; off never waits.
  const optIn = body => call('POST', '/v1/aster/auto/opt-ins', { grant_id: g2.body.id, ...body });
  assert.equal((await optIn({ opt_ins: ['thin'] })).body.error, 'not_accepted');
  assert.equal((await optIn({ opt_ins: ['nope'], accept_risks: true })).status, 400);
  assert.equal((await call('POST', '/v1/aster/auto/opt-ins', { opt_ins: ['thin'], accept_risks: true })).status, 400, 'the grant the page showed is named');
  const on = await optIn({ opt_ins: ['thin'], accept_risks: true });
  assert.deepEqual([on.status, on.body.grant.opt_ins, on.body.grant.id], [200, ['thin'], g2.body.id], 'the same grant');
  assert.deepEqual((await optIn({ opt_ins: ['thin'] })).body.grant.opt_ins, ['thin'], 'keeping one on asks nothing more');
  // Turned off after the worker read the grant: read again before the symbol's margin and leverage are set, and again
  // just before the order is sent. Either way nothing is sent.
  const thinOpened = () => sent.filter(x => x.p.symbol === 'THINUSDT' && x.method === 'POST' && ['/fapi/v3/order', '/fapi/v3/marginType', '/fapi/v3/leverage'].includes(x.path)).length;
  for (const path of ['/fapi/v3/positionRisk', '/fapi/v3/leverage']) {
    delete positions.THINUSDT; // no position yet: the margin and leverage are set first
    assert.equal((await optIn({ opt_ins: ['thin'], accept_risks: true })).status, 200);
    assert.equal((await call('POST', '/v1/aster/auto/orders', { symbol: 'THINUSDT', side: 'long', size_usd: 50, leverage: 2 })).status, 201);
    const before = thinOpened();
    onPath = { path, fn: async () => assert.equal((await optIn({ opt_ins: [] })).status, 200) };
    await tick();
    assert.equal(onPath, null, `the opt-out landed mid-send (${path})`);
    assert.match((await intents())[0].error, /^Not opened: .*THINUSDT.*haven't opted into thin markets/);
    assert.equal(thinOpened() - before, path === '/fapi/v3/positionRisk' ? 0 : 2, path === '/fapi/v3/positionRisk' ? 'not even the margin or leverage was set' : 'the margin and leverage set before it, never the order');
  }
  // A session another of the account's wallets signed in to (here a Solana one) can't turn a risk on; it can turn one off.
  const asOther = (b) => fetch(base + '/v1/aster/auto/opt-ins', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueToken(acct, { signer: 'So1anaSigner1111111111111111111111111111111' })}` }, body: JSON.stringify({ grant_id: g2.body.id, ...b }) }).then(async r => ({ status: r.status, body: await r.json() }));
  assert.equal((await asOther({ opt_ins: ['thin'], accept_risks: true })).body.error, 'other_wallet');
  assert.equal((await asOther({ opt_ins: [] })).status, 200);
  // Another wallet linked to the account can't turn a risk on for the wallet that approved the key; it can turn one off.
  await db.query(`UPDATE aster_auto_grants SET wallet = '0x00000000000000000000000000000000000000aa' WHERE id = $1`, [g2.body.id]);
  assert.equal((await optIn({ opt_ins: ['thin'], accept_risks: true })).body.error, 'other_wallet');
  assert.equal((await optIn({ opt_ins: [] })).status, 200);
  // Nor open on that wallet's grant: openings only for the wallet that approved the key.
  assert.equal((await call('POST', '/v1/aster/auto/orders', { symbol: 'BTCUSDT', side: 'long', size_usd: 50, leverage: 2 })).body.error, 'other_wallet');
  await db.query(`UPDATE aster_auto_grants SET wallet = $2 WHERE id = $1`, [g2.body.id, wallet.toLowerCase()]);
  // A copy's opening only while its follow is on: a stopped follow queues nothing, and one stopped since isn't sent.
  const { rows: [stopped] } = await db.query(`SELECT id FROM hl_copy_follows WHERE account_id = $1 AND status <> 'active' LIMIT 1`, [acct.id]);
  await assert.rejects(auto.queue({ id: acct.id, wallet }, { symbol: 'BTCUSDT', side: 'long', size_usd: 50, leverage: 2 }, { source: 'agent', followId: stopped.id }), e => e.code === 'follow_stopped');
  await db.query(`UPDATE hl_copy_follows SET status = 'active' WHERE id = $1`, [stopped.id]);
  await auto.queue({ id: acct.id, wallet }, { symbol: 'BTCUSDT', side: 'long', size_usd: 50, leverage: 2 }, { source: 'agent', followId: stopped.id });
  await db.query(`UPDATE hl_copy_follows SET status = 'stopped' WHERE id = $1`, [stopped.id]);
  await tick();
  assert.equal((await intents())[0].error, 'Not opened: you stopped copying this trader. Nothing was sent.');
  // A grant approved since the page loaded keeps its own choice.
  const g3 = await grantWith({ ...LIMITS });
  assert.equal(g3.status, 201);
  assert.equal((await optIn({ opt_ins: ['thin'], accept_risks: true })).body.error, 'grant_changed');
  assert.deepEqual((await call('GET', '/v1/aster/auto')).body.grant.opt_ins, []);
  // The IOC limit is the band's edge rounded toward the mark: rounding never widens the band (0.5% here).
  assert.deepEqual([auto.limitPx(1, false, '0.1'), auto.limitPx(1, true, '0.1'), auto.limitPx(65000, false, '0.1'), auto.limitPx(65000, true, '0.1')], ['1', '1', '64675', '65325']);
  assert.equal(auto.limitPx(3.21, false, '0.01'), '3.2', 'a sale: 3.19395 rounded up, never down to 3.19');
  await call('POST', '/v1/aster/auto/revoke', {});
  assert.equal((await call('POST', '/v1/aster/auto/opt-ins', { grant_id: g3.body.id, opt_ins: [] })).body.error, 'no_grant');
});
