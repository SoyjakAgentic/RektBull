/**
 * Final review (before launch) of every way a fee becomes Points and referral cash: rewards/points.js (credit),
 * rewards/referrals.js (onFee) and each caller (Trade desk, cross-chain, CoW, Hyperliquid, Polymarket fills and profit
 * share, Meme Router and Solana order fills, budgets, automatic swaps).
 *
 * Each "FR-A…" test was a finding's proof (3 December 2026), turned into a regression test once it was fixed: its title
 * says what now holds. Tests titled "(held)" assert behaviour the review checked and found sound. Nothing here touches
 * a real key, network or funds: Polymarket, Hyperliquid, CoW, Solana RPC and prices are stand-ins.
 *
 *   TEST_DATABASE_URL=postgres://rb:rb@localhost:5432/rektbull_test node --test test/feesFinalReview.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const path = require('path');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', DATABASE_URL: DB || '', NEW_WALLET_CHECK_CHAINS: '', HL_ENABLED: 'true', HL_NETWORK: 'testnet',
  RPC_URLS_BASE: 'http://rpc.test', RPC_URLS_BSC: 'http://rpc.test',
});
for (const k of ['REFERRAL_REFERRER_CASH_BPS', 'REFERRAL_REFERRER_POINTS_BPS', 'REFERRAL_REFEREE_CASH_BPS', 'REFERRAL_REFEREE_POINTS_BPS', 'REFERRAL_PARTNER_MAX_BPS',
  'REFERRAL_MONTHS', 'REFERRAL_ATTACH_DAYS', 'REFERRAL_CASH_HOLD_HOURS']) delete process.env[k];

const { ethers } = require('ethers');
const fx = name => JSON.parse(require('fs').readFileSync(path.join(__dirname, 'fixtures', 'polymarket', name), 'utf8'));

test('fees to referral cash: final review', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(async () => { await db.getPool().end(); });
  require('../src/admin/settings').reset();

  // Stand-ins: no RPC, a fixed price for everything priced.
  const rpc = require('../src/providers/rpc');
  rpc.evmRpc = async (_c, method) => { throw new Error(`unexpected RPC ${method}`); };
  rpc.solanaRpc = async method => { throw new Error(`unexpected Solana RPC ${method}`); };
  require('../src/providers/prices').usdPrice = async () => 150;

  const env = require('../src/config/env');
  const points = require('../src/rewards/points');
  const referrals = require('../src/rewards/referrals');

  /* ── accounts ── */
  const rand = () => ethers.Wallet.createRandom().address.toLowerCase();
  const ins = (wallet = rand()) => db.query(`INSERT INTO accounts (wallet, wallet_linked_at) VALUES ($1, now() - interval '3 days') RETURNING *`, [wallet]).then(r => r.rows[0]);
  /** A referrer R and an account E signed up with R's code. */
  const pair = async () => {
    const R = await ins();
    const E = await ins();
    await referrals.attach(E, (await referrals.codeFor(R.id)).code);
    return { R, E };
  };
  const cash = async id => Number((await db.query('SELECT COALESCE(SUM(amount_usd), 0) AS c FROM referral_cash WHERE account_id = $1', [id])).rows[0].c);
  const pts = id => points.balance(id);

  /* ── Polymarket stand-in (test/polymarket.test.js's): routes by URL, the builder-trades feed by builder code ── */
  const pm = require('../src/providers/polymarket');
  const cache = require('../src/lib/cache');
  const events = fx('events.json');
  const market = events[0].markets[0];
  const assetId = JSON.parse(market.clobTokenIds)[0];
  const MAIN = '0x' + 'b1'.repeat(32);
  const AI = '0x' + 'a1'.repeat(32);
  Object.assign(env, {
    polymarketEnabled: true, polymarketBuilderCode: MAIN, polymarketTakerFeeBps: 10, polymarketMakerFeeBps: 10,
    polymarketAiBuilderCode: AI, polymarketAiTakerFeeBps: 100, polymarketAiMakerFeeBps: 50,
  });
  const feed = { [MAIN]: [], [AI]: [] };
  pm.http.get = async (url, opts) => {
    if (url.includes('/builder/trades')) return { data: { data: feed[opts.params.builder_code] || [], next_cursor: 'LTE=' } };
    if (url.includes('/markets')) return { data: [market] };
    if (url.includes('/book')) return { data: fx('book.json') };
    throw Object.assign(new Error('Request failed with status code 404'), { response: { status: 404, data: { error: 'not found' } } });
  };
  const clearCache = async () => { cache._memory.clear(); await db.query("DELETE FROM cache WHERE key LIKE 'polymarket:%'").catch(() => {}); };
  const fills = require('../src/polymarket/fills');
  const desk = require('../src/polymarket/desk');
  const pmWallets = require('../src/polymarket/wallets');
  const fill = (id, o) => ({ id, tradeType: 'TAKER', takerOrderHash: '0x' + crypto.randomBytes(32).toString('hex'), sizeUsdc: '10000000000', status: 'TRADE_STATUS_CONFIRMED', ...o });
  /** A user turned on automatic entries: the session row auto.start writes for the account's own Deposit Wallet. */
  const session = (acct, dw) => db.query(
    `INSERT INTO polymarket_sessions (id, account_id, signer, wallet, session_signer, valid_until, stop_at, max_order_usd, max_day_usd, status)
     VALUES ($1, $2, $3, $4, $5, $6, now() + interval '30 days', 1000, 10000, 'active')`,
    [crypto.randomUUID(), acct.id, acct.wallet, dw.toLowerCase(), rand(), Math.floor(Date.now() / 1000) + 180 * 86400]);
  /** Prepares an order (POST /v1/polymarket/orders) for `acct`, naming `address` as its Polymarket wallet. */
  const prepare = async (acct, input = {}) => {
    await clearCache();
    return desk.prepare(acct, { asset_id: assetId, market_slug: market.slug, side: 'BUY', order_type: 'GTC', price: '0.02', size: '100', ...input });
  };

  /* ══ Polymarket fills (polymarket/fills.js): never in an earlier review's scope ══ */

  await t.test('FR-A1 (High): naming another wallet in a prepared order takes none of its Polymarket fills; a wallet counts only when derived from the account\'s own key', async () => {
    // The victim runs automatic entries (RektBull's Session Key on their own Deposit Wallet). Those orders are kept in
    // polymarket_auto_orders, not polymarket_orders, so fills.accountFor finds them by the fill's maker wallet.
    const victim = await ins();
    const dw = pmWallets.depositWalletAddress(ethers.getAddress(victim.wallet)).toLowerCase();
    await session(victim, dw);
    feed[AI] = [fill('fr-a1-1', { builder: AI, maker: dw })]; // $10,000 filled at the AI code's 1%: a $100 fee
    await fills.tick();
    assert.equal(await pts(victim.id), 250, 'before: the victim\'s own fill earns the victim 250 points ($100 at 25%)');

    // The attacker: an account referred by their own second account. The victim's wallet is public (every fill in
    // RektBull's builder-trades feed names its maker). Preparing an order needs no signature and accepts any
    // `address` (polymarket/wallets.js resolve): the row it writes names the victim's wallet.
    const { R, E: attacker } = await pair();
    const order = await prepare(attacker, { wallet_type: 'deposit', address: dw });
    assert.equal(order.wallet.toLowerCase(), dw, 'the order is prepared for the victim\'s wallet, for the attacker\'s account');

    // The next pass: a new fill of the victim's, and the one already credited (read again: the feed is re-read for two days).
    feed[AI] = [fill('fr-a1-1', { builder: AI, maker: dw }), fill('fr-a1-2', { builder: AI, maker: dw })];
    await fills.tick();
    assert.equal(await pts(victim.id), 500, 'the victim\'s new $100 fee is the victim\'s: the wallet is derived from the victim\'s key');
    assert.deepEqual([await cash(attacker.id), await cash(R.id), await pts(attacker.id)], [0, 0, 0], 'the account that only named the wallet gets nothing');

    // Only named, never derived: a Proxy or Safe address, or an older Deposit Wallet, matches no one by the wallet alone.
    const proxy = rand();
    const owner = await ins();
    await prepare(owner, { wallet_type: 'proxy', address: proxy });
    feed[AI] = [fill('fr-a1-proxy', { builder: AI, maker: proxy, tradeType: 'MAKER' })];
    await fills.tick();
    assert.equal(await pts(owner.id), 0, 'a named wallet: only an order hash ties its fills to an account');

    // An automatic entry is matched by the hash of the order RektBull's Session Key signed (kept since this fix).
    const auto = await ins();
    const adw = pmWallets.depositWalletAddress(ethers.getAddress(auto.wallet)).toLowerCase();
    const sid = crypto.randomUUID();
    await db.query(
      `INSERT INTO polymarket_sessions (id, account_id, signer, wallet, session_signer, valid_until, stop_at, max_order_usd, max_day_usd, status)
       VALUES ($1, $2, $3, $4, $5, $6, now() + interval '30 days', 1000, 10000, 'active')`,
      [sid, auto.id, rand(), adw, rand(), Math.floor(Date.now() / 1000) + 180 * 86400]); // a signer that doesn't derive it: the hash alone decides
    const h = '0x' + crypto.randomBytes(32).toString('hex');
    await db.query(`INSERT INTO polymarket_auto_orders (id, account_id, session_id, market, asset_id, amount_usd, price_limit, order_hash) VALUES ($1, $2, $3, 'm', '1', 10, 0.5, $4)`,
      [crypto.randomUUID(), auto.id, sid, h]);
    feed[AI] = [fill('fr-a1-auto', { builder: AI, maker: adw, takerOrderHash: h }), fill('fr-a1-auto-other', { builder: AI, maker: rand(), takerOrderHash: h })];
    await fills.tick();
    assert.equal(await pts(auto.id), 250, 'its own wallet\'s fill, by the hash; the same hash on another wallet\'s fill: no one\'s');
    feed[AI] = [];
  });

  await t.test('FR-A2 (Medium): a fee credited once, to anyone, pays nothing more: no Points, no referral cash', async () => {
    // Cash is de-duplicated per (role, source, ref), Points per (source, ref); nothing says the fee as a whole was
    // credited already. A fee first credited to an account without a live referral, then to a referred one, pays the
    // second account and its referrer in cash as well.
    const first = await ins();
    const { R, E } = await pair();
    const r1 = await points.credit({ accountId: first.id, source: 'polymarket_fill', ref: 'fr-a2', feeUsd: 100 });
    assert.equal(Number(r1.points), 250);
    const r2 = await points.credit({ accountId: E.id, source: 'polymarket_fill', ref: 'fr-a2', feeUsd: 100 });
    assert.equal(r2, null, 'credit() reports nothing credited');
    assert.deepEqual([await cash(E.id), await cash(R.id), await pts(E.id)], [0, 0, 0], 'and nothing was: the fee was the first account\'s');
    // The same with one account whose freeze was lifted (or whose code was frozen when the fee was first seen).
    const { R: R2, E: E2 } = await pair();
    await referrals.setFrozen(E2.id, true, { wallet: '0xadmin', reason: 'review' });
    await points.credit({ accountId: E2.id, source: 'polymarket_fill', ref: 'fr-a2-frozen', feeUsd: 100 });
    assert.equal(await cash(E2.id), 0, 'frozen: the usual Points, no cash');
    await referrals.setFrozen(E2.id, false, { wallet: '0xadmin', reason: 'cleared' });
    await points.credit({ accountId: E2.id, source: 'polymarket_fill', ref: 'fr-a2-frozen', feeUsd: 100 }); // the feed read again
    assert.deepEqual([await cash(E2.id), await cash(R2.id)], [0, 0], 'unfrozen: the fee already rebated in Points pays no cash');
    // A fee that earned no Points (too small) is still credited once, and still counts as the account's first fee.
    const tiny = await ins();
    await points.credit({ accountId: tiny.id, source: 'swap', ref: 'fr-a2-tiny', feeUsd: 0.000001 });
    assert.equal(await pts(tiny.id), 0);
    await assert.rejects(referrals.attach(tiny, (await referrals.codeFor(R.id)).code), /before your first trade/);
  });

  await t.test('FR-A3 (Low): a fill is matched by takerOrderHash only when it is a TAKER fill of that order\'s own wallet', async () => {
    // A MAKER entry's takerOrderHash is the order that took it: when that order was prepared on RektBull by someone
    // else, the maker's fee is credited to the taker's account. Neither tradeType nor the fill's maker is checked.
    const taker = await ins();
    const maker = await ins();
    const takerDw = pmWallets.depositWalletAddress(ethers.getAddress(taker.wallet)).toLowerCase();
    const makerDw = pmWallets.depositWalletAddress(ethers.getAddress(maker.wallet)).toLowerCase();
    await prepare(taker);
    await prepare(maker);
    const { rows: [o] } = await db.query('SELECT order_hash FROM polymarket_orders WHERE account_id = $1', [taker.id]);
    feed[AI] = [];
    feed[MAIN] = [fill('fr-a3', { builder: MAIN, tradeType: 'MAKER', takerOrderHash: o.order_hash, maker: makerDw })];
    await fills.tick();
    assert.equal(await pts(maker.id), 25, 'the maker, whose order filled and paid ($10,000 at 0.1%: $10, 25 points), by its own derived wallet');
    assert.equal(await pts(taker.id), 0, 'the taker\'s account: not its fill');
    assert.notEqual(takerDw, makerDw);
    feed[MAIN] = [fill('fr-a3-taker', { builder: MAIN, takerOrderHash: o.order_hash, maker: rand() })];
    await fills.tick();
    assert.equal(await pts(taker.id), 0, 'a TAKER fill naming the hash but another wallet: not the order\'s account');
  });

  await t.test('Polymarket: a fill matched by the order hash RektBull stored credits the account that prepared it, even with its wallet squatted (held)', async () => {
    const owner = await ins();
    const dw = pmWallets.depositWalletAddress(ethers.getAddress(owner.wallet)).toLowerCase();
    await prepare(owner);
    const { rows: [o] } = await db.query('SELECT order_hash FROM polymarket_orders WHERE account_id = $1', [owner.id]);
    const { E: squatter } = await pair();
    await prepare(squatter, { wallet_type: 'deposit', address: dw });
    feed[AI] = [];
    feed[MAIN] = [fill('held-hash', { builder: MAIN, takerOrderHash: o.order_hash, maker: dw }), fill('held-matched', { builder: MAIN, maker: dw, takerOrderHash: o.order_hash, status: 'TRADE_STATUS_MATCHED' })];
    await fills.tick();
    assert.equal(await pts(owner.id), 25, 'a TAKER fill of the owner\'s own prepared order: the owner\'s');
    assert.equal(await cash(squatter.id), 0);
    feed[MAIN] = [];
  });

  /* ══ Hyperliquid perps, by hand (routes/hyperliquid.js /exchange) ══ */

  await t.test('FR-A4 (Low): a relayed Hyperliquid order earns Points and cash only when signed by the account\'s wallet or an agent it approved', async () => {
    const H = require('../public/hl-core.js');
    const hl = require('../src/providers/hyperliquid');
    const BUILDER = '0x' + 'b2'.repeat(20);
    const saved = { a: env.hlBuilderAddress, f: env.hlBuilderFeeTenthsBps, e: env.hlEnabled };
    Object.assign(env, { hlBuilderAddress: BUILDER, hlBuilderFeeTenthsBps: 10, hlEnabled: true });
    t.after(() => Object.assign(env, { hlBuilderAddress: saved.a, hlBuilderFeeTenthsBps: saved.f, hlEnabled: saved.e }));
    await require('../src/compliance/regions').set('hyperliquid', [], { wallet: '0xtest', reason: 'tests run from no country' });
    const asked = [];
    const approved = [];
    hl._reset();
    hl.setTransport(async (p, body) => {
      asked.push(p === '/exchange' ? 'exchange' : body.type);
      if (p === '/exchange') return { status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: '1', avgPx: '60000', oid: 7 } }] } } };
      if (body.type === 'extraAgents') return approved.map(a => ({ name: 'rektbull-web', address: a, validUntil: Date.now() + 86400000 }));
      throw new Error(`unexpected ${body.type}`);
    });
    const server = require('../src/app').createApp().listen(0);
    t.after(() => server.close());
    const { R, E } = await pair();
    // An agent key that E's wallet never approved: on Hyperliquid this order trades (and pays the builder fee from)
    // whichever account approved this agent, not E's wallet. The relay checks the signer only on approvals.
    const strangersAgent = ethers.Wallet.createRandom();
    const action = H.orderAction([H.orderWire({ asset: 0, isBuy: true, px: '60600', sz: '1', tif: 'Ioc' })], { builder: { b: BUILDER, f: 10 } });
    const send = async key => {
      const nonce = Date.now() + Math.floor(Math.random() * 1000);
      const body = { action, nonce, signature: await H.signL1(key, action, { nonce, mainnet: hl.isMainnet(), expiresAfter: nonce + 30000 }), expiresAfter: nonce + 30000 };
      const r = await fetch(`http://127.0.0.1:${server.address().port}/v1/hyperliquid/exchange`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${require('../src/auth/siwe').issueToken(E)}` }, body: JSON.stringify(body),
      });
      assert.equal(r.status, 200, await r.text());
    };
    await send(strangersAgent);
    assert.deepEqual(asked, ['exchange', 'extraAgents'], 'Hyperliquid is asked which agents E\'s wallet approved');
    assert.deepEqual([await cash(E.id), await cash(R.id), await pts(E.id)], [0, 0, 0], 'a stranger\'s agent: the fill (and its fee) was the stranger\'s account\'s');
    // E's own agent: $60,000 filled at 0.01%, a $6 fee, credited to E and E's referrer.
    const mine = ethers.Wallet.createRandom();
    approved.push(mine.address.toLowerCase());
    await send(mine);
    assert.deepEqual([await cash(E.id), await cash(R.id)], [0.6, 1.8]);
  });

  await t.test('Hyperliquid: an order naming another builder, or RektBull\'s at another rate, is refused before Hyperliquid sees it, so earns nothing (held)', () => {
    const relay = require('../src/hyperliquid/relay');
    const H = require('../public/hl-core.js');
    Object.assign(env, { hlBuilderAddress: '0x' + 'b2'.repeat(20), hlBuilderFeeTenthsBps: 10 });
    const sig = { r: '0x' + '11'.repeat(32), s: '0x' + '22'.repeat(32), v: 27 };
    const order = b => ({ action: H.orderAction([H.orderWire({ asset: 0, isBuy: true, px: '1', sz: '1', tif: 'Ioc' })], { builder: b }), nonce: Date.now(), signature: sig });
    assert.throws(() => relay.check(order({ b: '0x' + 'cc'.repeat(20), f: 10 }), { wallet: rand() }), e => e.code === 'wrong_builder');
    assert.throws(() => relay.check(order({ b: '0x' + 'b2'.repeat(20), f: 100 }), { wallet: rand() }), e => e.code === 'wrong_fee');
    assert.throws(() => relay.check(order({ b: '0x' + 'b2'.repeat(20), f: relay.decidedRates().open }), { wallet: rand() }), e => e.code === 'wrong_fee', 'the trade service\'s rate, from the page: refused');
  });

  /* ══ Solana order fills (trade/solanaOrders.js confirmFills, trade/solanaOrderProgram.js filledEvents) ══ */

  await t.test('FR-A5 (Low): a Solana fill\'s fee is read only from the order program\'s own Filled event for that order', async () => {
    const op = require('../src/trade/solanaOrderProgram');
    const { encode } = require('../src/lib/base58');
    const solOrders = require('../src/trade/solanaOrders');
    const { R, E } = await pair();
    const ownerBytes = crypto.randomBytes(32);
    const owner = encode(ownerBytes);
    const order = encode(crypto.randomBytes(32));
    const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
    const filled = (fee) => `Program data: ${Buffer.concat([op.DISC.filled, Buffer.from(require('../src/lib/base58').decode(order)), ownerBytes, u64(1_000_000), u64(fee), u64(5_000_000), u64(1)]).toString('base64')}`;
    const ORDERS = 'RektBu11Orders1111111111111111111111111111111';
    const EVIL = 'Evi1Hook111111111111111111111111111111111111';
    // The real event (0.01 SOL fee) comes last, after the venue call; a line logged by another program inside the
    // venue call (a hook, an AMM, anything that runs in the fill) comes first and is the one taken.
    const logs = [
      `Program ${ORDERS} invoke [1]`, 'Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 invoke [2]', `Program ${EVIL} invoke [3]`,
      filled(10_000n * 1_000_000_000n), `Program ${EVIL} success`, 'Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 success', filled(10_000_000n), `Program ${ORDERS} success`,
    ];
    assert.equal(op.filledEvents(logs).length, 2, 'both lines decode as Filled events');
    assert.equal(op.filledEvents(logs, ORDERS).length, 1, 'only one is the order program\'s own');
    assert.equal(op.filledEvents([...logs.slice(0, 4), 'Log truncated'], ORDERS).length, 0, 'cut-short logs: none');
    const { rows: [o] } = await db.query(
      `INSERT INTO solana_orders (account_id, owner, order_address, program, nonce, kind, token, token_program, decimals, source, amount_in, min_out, ref_out, executor, valid_until, state)
       VALUES ($1, $2, $3, $4, 1, 'stop_loss', $5, 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 6, $6, 1000000, 1, 1, $7, now() + interval '1 day', 'triggered') RETURNING id`,
      [E.id, owner, order, ORDERS, encode(crypto.randomBytes(32)), encode(crypto.randomBytes(32)), encode(crypto.randomBytes(32))]);
    const sig = encode(crypto.randomBytes(64));
    await db.query(`INSERT INTO solana_order_fills (order_id, signature, amount_in, state) VALUES ($1, $2, 1000000, 'sent')`, [o.id, sig]);
    rpc.solanaRpc = async method => {
      if (method === 'getSignatureStatuses') return { value: [{ confirmationStatus: 'confirmed', err: null }] };
      if (method === 'getBlockHeight') return 100;
      if (method === 'getTransaction') return { meta: { err: null, logMessages: logs } };
      throw new Error(`unexpected Solana RPC ${method}`);
    };
    try { await solOrders._confirmFills(); } finally { rpc.solanaRpc = async m => { throw new Error(`unexpected Solana RPC ${m}`); }; }
    // The program took 0.01 SOL: $1.50 at $150. The 10,000 SOL line another program logged counts for nothing.
    assert.equal(await cash(E.id), 0.15, 'the user\'s 10%');
    assert.equal(await cash(R.id), 0.45, 'the referrer\'s 30%');
  });

  await t.test('Meme Router fills (EVM): only the router\'s own Filled events count (held)', () => {
    const tx = require('../src/trade/memeOrderTx');
    const router = '0x' + '7e'.repeat(20);
    const account = rand();
    const ev = tx.ROUTER.encodeEventLog('Filled', ['0x' + '01'.repeat(32), account, rand(), rand(), 100n, 10n ** 24n, false, 1n]);
    assert.equal(tx.filledEvents([{ address: '0x' + '66'.repeat(20), ...ev }], router, account).length, 0, 'the same event from another contract: ignored');
    assert.equal(tx.filledEvents([{ address: router, ...ev }], router, account).length, 1);
  });

  /* ══ CoW Swap orders (trade/cow.js refresh) ══ */

  const cowRow = async (acct, o = {}) => {
    const { rows: [r] } = await db.query(
      `INSERT INTO cow_orders (account_id, chain, side, token, base, wallet, sell_token, buy_token, sell_amount, quoted_buy_amount, min_buy_amount, sell_decimals, buy_decimals,
         value_usd, network_cost, fee_bps, fee_usd, slippage_bps, app_data, app_data_hash, order_data, checks, valid_to, status, uid)
       VALUES ($1, 'base', 'buy', $2, 'USDC', $3, $4, $2, 10000000, 1000, 1, 6, 18, $5, $6, 100, $7, 50, '{}', '0x', '{}', '[]', now() + interval '20 minutes', 'open', $8) RETURNING *`,
      [acct.id, rand(), acct.wallet, rand(), o.value_usd ?? 10, o.network_cost ?? 0, o.fee_usd ?? 0.075, '0x' + crypto.randomBytes(56).toString('hex')]);
    return r;
  };

  await t.test('CoW: a fill earns the order\'s fee once; an expired order earns nothing (held)', async () => {
    const cow = require('../src/trade/cow');
    const status = { s: 'fulfilled', buy: '1000' };
    require('../src/providers/cow').setTransport(async (method, p) => {
      if (p.includes('/orders/')) return { status: status.s, executedSellAmount: '10000000', executedBuyAmount: status.buy };
      if (p.includes('/trades')) return [{ txHash: '0x' + 'ab'.repeat(32) }];
      throw new Error(`unexpected CoW ${method} ${p}`);
    });
    const { R, E } = await pair();
    const row = await cowRow(E, { fee_usd: 100 });
    const done = await cow.refresh(row);
    assert.equal(done.status, 'filled');
    await cow.refresh({ ...row, status: 'open', checked_at: null }); // read again: the row is no longer open
    assert.deepEqual([await cash(E.id), await cash(R.id)], [10, 30]);
    status.s = 'expired';
    const late = await cowRow(E, { fee_usd: 100 });
    await cow.refresh(late);
    assert.equal(await cash(E.id), 10, 'expired: nothing');
  });

  await t.test('FR-A6 (Info): a CoW buy\'s fee is worked out on what is bought, after CoW\'s network cost', () => {
    // CoW's partner fee is a share of the BUY amount, after CoW's network cost (taken from what's sold). On a $10 buy whose
    // network cost is $6, CoW takes 1% of about $4: RektBull's 75% of it is $0.03, not $0.075.
    const cow = require('../src/trade/cow');
    const a = cow.amounts({ sellAmount: '4000000', feeAmount: '6000000', buyAmount: '1000' }, { feeBps: 100, slippageBps: 50 });
    assert.equal(Math.round(cow.feeUsdFor('buy', 10, a, 100) * 1e6) / 1e6, 0.03);
    assert.equal(Math.round(cow.feeUsdFor('sell', 10, a, 100) * 1e6) / 1e6, 0.075, 'a sale\'s value is already what\'s bought');
  });

  /* ══ referrals.onFee and attach ══ */

  await t.test('FR-A7 (Info): the cash and Points shares of a fee never come to more than the fee, whatever the settings', async () => {
    const saved = { rc: env.referralReferrerCashBps, ec: env.referralRefereeCashBps, max: env.referralPartnerMaxBps };
    // Each within what config/env.js allows (cash shares up to 50%, a partner rate up to 60%).
    Object.assign(env, { referralRefereeCashBps: 5000, referralPartnerMaxBps: 6000 });
    try {
      const { R, E } = await pair();
      await assert.rejects(referrals.setPartner(R.id, 60, { wallet: '0xadmin', reason: 'partner' }), /0% to 20%/, 'a partner rate past what the other shares leave is refused');
      await db.query('UPDATE referral_codes SET partner_bps = 6000 WHERE account_id = $1', [R.id]); // and one set before the settings changed
      await points.credit({ accountId: E.id, source: 'swap', ref: 'fr-a7', feeUsd: 100 });
      const pointUsd = points.config().point_usd;
      const total = await cash(E.id) + await cash(R.id) + (await pts(E.id) + await pts(R.id)) * pointUsd;
      assert.deepEqual([await cash(E.id), await cash(R.id)], [50, 20], 'the referrer\'s cash is what the other shares left');
      assert.ok(total <= 100 + 1e-9, `$${total} paid on a $100 fee`);
    } finally { Object.assign(env, { referralReferrerCashBps: saved.rc, referralRefereeCashBps: saved.ec, referralPartnerMaxBps: saved.max }); }
  });

  await t.test('onFee: once per fee, the window, frozen accounts, the partner cap (held)', async () => {
    const { R, E } = await pair();
    await points.credit({ accountId: E.id, source: 'swap', ref: 'h-1', feeUsd: 100 });
    await points.credit({ accountId: E.id, source: 'swap', ref: 'h-1', feeUsd: 100 });
    assert.deepEqual([await cash(E.id), await cash(R.id), await pts(E.id), await pts(R.id)], [10, 30, 200, 100], 'once: 10%/30% cash, 20%/10% Points');
    await points.credit({ accountId: E.id, source: 'crosschain', ref: 'h-1', feeUsd: 100 });
    assert.equal(await cash(E.id), 20, 'the same ref under another source is another fee');
    // A partner rate over the cap is capped.
    await db.query('UPDATE referral_codes SET partner_bps = 9000 WHERE account_id = $1', [R.id]);
    await points.credit({ accountId: E.id, source: 'swap', ref: 'h-2', feeUsd: 100 });
    assert.equal(await cash(R.id), 60 + env.referralPartnerMaxBps / 100);
    await db.query('UPDATE referral_codes SET partner_bps = NULL WHERE account_id = $1', [R.id]);
    // A frozen referrer: the user is paid, the referrer isn't.
    await referrals.setFrozen(R.id, true, { wallet: '0xadmin', reason: 'review' });
    const before = await cash(R.id);
    await points.credit({ accountId: E.id, source: 'swap', ref: 'h-3', feeUsd: 100 });
    assert.equal(await cash(R.id), before);
    assert.equal(await cash(E.id), 40);
    await referrals.setFrozen(R.id, false, { wallet: '0xadmin', reason: 'cleared' });
    // After the window: the usual rebate, no cash.
    await db.query(`UPDATE referrals SET ends_at = now() - interval '1 second' WHERE referee_id = $1`, [E.id]);
    const p = await pts(E.id);
    await points.credit({ accountId: E.id, source: 'swap', ref: 'h-4', feeUsd: 100 });
    assert.deepEqual([await cash(E.id), await pts(E.id) - p], [40, 250]);
    // Withdrawable only after the hold.
    assert.equal((await referrals.balance(E.id)).withdrawable, 0, 'all of it is still on its 24-hour hold');
  });

  await t.test('attach: never one\'s own code, never after a fee, never a second code, never after the window (held)', async () => {
    const R = await ins();
    const code = (await referrals.codeFor(R.id)).code;
    await assert.rejects(referrals.attach(R, code), /your own code/);
    const late = await ins();
    await db.query(`UPDATE accounts SET created_at = now() - interval '8 days' WHERE id = $1`, [late.id]);
    await assert.rejects(referrals.attach(late, code), /first 7 days/);
    const traded = await ins();
    await points.credit({ accountId: traded.id, source: 'swap', ref: 'attach-1', feeUsd: 10 });
    await assert.rejects(referrals.attach(traded, code), /before your first trade/);
    const { E } = await pair();
    await assert.rejects(referrals.attach(E, code), /another referral code/);
  });
});
