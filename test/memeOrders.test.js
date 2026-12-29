/**
 * Orders on BNB Chain and Base (src/trade/memeOrders.js), on the real database
 * with a stand-in chain (an RPC that answers as the Meme Router and the tokens
 * would), 0x, four.meme and the price feeds: placed (the worst case, the
 * router's own hash), signed (the user's key checked; the approval and the
 * wrapping their wallet sends), fired by its price, filled by the executor
 * (checked as a call first, signed, recorded, sent), confirmed from the
 * router's Filled event; below the floor not sent; Meme Watch exits; the
 * emergency stop; cancelling one or all. The calls themselves run against the
 * router in contracts/test/memeOrdersService.test.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { DATABASE_URL: DB || '', JWT_SECRET: 'test-secret' });
const env = require('../src/config/env');
const tx = require('../src/trade/memeOrderTx');
const orders = require('../src/trade/memeOrders');

const { standIn, E18, ROUTER_BASE, ROUTER_BSC, AH, TM2, WETH, WBNB, BULL, FOUR, FEE_WALLET, net, MULTICALL3 } = require('./helpers/memeChain');

test('off until set up: a plain reason, and nothing runs', async () => {
  const saved = { ...env };
  try {
    Object.assign(env, { memeOrdersEnabled: false });
    assert.match(orders.config().off, /once RektBull's Meme Router has been audited and deployed/);
    await assert.rejects(orders.prepare({ id: 1, wallet: '0x' + 'ab'.repeat(20) }, { chain: 'base', kind: 'stop_loss', token: BULL }), e => e.status === 503);
    assert.deepEqual(await orders.tick(), { skipped: orders.config().off });
    Object.assign(env, { memeOrdersEnabled: true, memeRouters: {}, memeOrdersExecutor: '' });
    assert.match(orders.config().off, /MEME_ROUTERS/);
    Object.assign(env, { memeRouters: { base: ROUTER_BASE, solana: 'x' } });
    assert.match(orders.config().off, /MEME_ORDERS_EXECUTOR/);
    Object.assign(env, { memeOrdersExecutor: '0x' + 'e'.repeat(40) });
    assert.deepEqual(orders.config().routers, { base: ROUTER_BASE }, 'only BNB Chain and Base, only addresses');
    await assert.rejects(orders.prepare({ id: 1, wallet: '0x' + 'ab'.repeat(20) }, { chain: 'ethereum', kind: 'stop_loss', token: BULL }), /chain must be base or bsc/);
  } finally { Object.assign(env, saved); }
});


test('orders on BNB Chain and Base, end to end: placed, signed, fired, filled by the executor, confirmed; below the floor; Meme Watch exits; the stop; cancelling', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const cache = require('../src/lib/cache');
  const fresh = async () => { cache._memory.clear(); await db.query('DELETE FROM cache'); }; // prices are cached 10 seconds
  const user = ethers.Wallet.createRandom();
  const exec = ethers.Wallet.createRandom();
  const owner = user.address.toLowerCase();
  const saved = { ...env };
  Object.assign(env, { memeOrdersEnabled: true, memeRouters: { base: ROUTER_BASE, bsc: ROUTER_BSC }, memeOrdersExecutor: exec.address.toLowerCase() });
  const chain = standIn();
  orders._setProvider(name => chain.provider(orders.CHAINS[name].chainId));
  let nonce = 0;
  orders._setExecutor(async (name, p) => ({
    address: exec.address.toLowerCase(),
    signer: {
      populateTransaction: async c => ({ to: c.to, data: c.data, value: 0n, chainId: orders.CHAINS[name].chainId, nonce: c.nonce ?? nonce++, gasLimit: 300_000n, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1_000_000n, type: 2 }),
      signTransaction: t2 => exec.signTransaction(t2),
    },
  }));
  chain.native.set(exec.address.toLowerCase(), E18);

  const zeroex = require('../src/trade/zeroex');
  const lp = require('../src/services/launchpads');
  const dd = require('../src/services/dueDiligence');
  const launches = require('../src/services/launches');
  const dexscreener = require('../src/providers/dexscreener');
  const prices = require('../src/providers/prices');
  const orig = { identify: lp.identify, fbq: lp.fourMemeBuyQuote, fsq: lp.fourMemeSellQuote, quick: dd.quickCheck, forTrade: launches.forTrade, pairs: dexscreener.pairs, usd: prices.usdPrice };
  t.after(async () => {
    Object.assign(lp, { identify: orig.identify, fourMemeBuyQuote: orig.fbq, fourMemeSellQuote: orig.fsq });
    dd.quickCheck = orig.quick; launches.forTrade = orig.forTrade; dexscreener.pairs = orig.pairs; prices.usdPrice = orig.usd;
    orders._setProvider(null); orders._setExecutor(null); Object.assign(env, saved);
    await db.getPool().end();
  });

  // 0x: a sale of BULL brings `sellRate` wei of ETH per whole coin; a quote's minimum is 3% under it.
  let sellRate = 5n * 10n ** 13n; // 0.00005 ETH a coin: 1,000 coins = 0.05 ETH = $150 at $3,000
  const zx = [];
  require('./helpers/zeroexQuotes').install(); // 0x's firm quotes are read back (TD-1): placeholder transactions get 0x's real shape
  zeroex.setTransport(async (path, params) => {
    zx.push({ path, params });
    const buyAmount = String(BigInt(params.sellAmount) * sellRate / E18);
    const q = { liquidityAvailable: true, sellAmount: params.sellAmount, buyAmount, minBuyAmount: String(BigInt(buyAmount) * 97n / 100n) };
    if (path.endsWith('/quote')) q.transaction = { to: AH, data: '0xc0ffee', value: '0' };
    return q;
  });
  let price = { [BULL]: 0.15, [FOUR]: 0.03 };
  dexscreener.pairs = async (c, tokens) => Object.fromEntries(tokens.map(tk => [tk, { price_usd: price[tk], symbol: tk === BULL ? 'BULL' : 'FOUR' }]));
  prices.usdPrice = async id => (id.includes('binance') ? 600 : 3000);
  lp.identify = async (c, token) => (c === 'bsc' && token === FOUR
    ? { launchpad: 'fourmeme', state: 'curve', quote: 'bnb', token_manager: TM2 } : { launchpad: null });
  let fourRate = 20000n; // coins per BNB on the curve
  lp.fourMemeBuyQuote = async (token, funds) => ({ amount: funds * fourRate, msgValue: funds, manager: TM2 });
  lp.fourMemeSellQuote = async (token, amount) => ({ funds: amount / fourRate * 98n / 100n, fee: 0n });
  dd.quickCheck = async () => ({ verdict: 'low', flags: [] });
  launches.forTrade = async () => ({ young: false, risk: 'ok', detail: 'old enough' });

  const { rows: [{ id: acct }] } = await db.query(`INSERT INTO accounts (wallet) VALUES ($1) RETURNING id`, [owner]);
  const account = { id: acct, wallet: owner };
  chain.hold(BULL, owner, 1000n * E18);
  chain.hold(WETH, owner, 0n);
  chain.hold(WBNB, owner, 0n);
  chain.hold(FOUR, owner, 0n);
  const signFor = async p => {
    const { EIP712Domain, ...types } = p.typed_data.types;
    assert.equal(EIP712Domain.length, 4);
    return user.signTypedData(p.typed_data.domain, types, p.typed_data.message);
  };
  const lastFill = () => {
    const sent = ethers.Transaction.from(chain.sent[chain.sent.length - 1].raw);
    assert.equal(sent.from.toLowerCase(), exec.address.toLowerCase(), 'signed by the executor');
    const c = tx.ROUTER.parseTransaction({ data: sent.data });
    assert.equal(c.name, 'fill');
    return { sent, o: tx.order(c.args[0].toObject()), sig: c.args[1], f: c.args[2].toObject() };
  };

  // 1. A stop-loss on Base: the checks, the worst case, and the order for the user's wallet to sign.
  const p = await orders.prepare(account, { chain: 'base', kind: 'stop_loss', token: BULL, stop_pct: 20, floor_pct: 40, days: 7 });
  assert.equal(p.order.state, 'prepared');
  assert.equal(p.order.trigger_native, '0.04');
  assert.equal(p.order.floor_native, '0.0297', 'down 40%, less the 1% fee');
  assert.match(p.worst_case[0], /your 1,000 BULL are sold for 0\.0297 ETH after the 1% fee \(your floor\)/);
  assert.equal(p.chain_id, '0x2105');
  assert.deepEqual(p.typed_data.domain, { name: 'RektBull Meme Router', version: '1', chainId: 8453, verifyingContract: ethers.getAddress(ROUTER_BASE) });
  const m = p.typed_data.message;
  assert.deepEqual([m.account, m.executor, m.tokenIn, m.tokenOut, m.amountIn, m.minAmountOut], [user.address, ethers.getAddress(exec.address), ethers.getAddress(BULL), tx.NATIVE, (1000n * E18).toString(), (297n * 10n ** 14n).toString()]);
  assert.ok(p.checks.some(c => c.check === 'order' && /hashOrder/.test(c.source)), 'the router\'s own hash was checked');
  assert.ok(zx.every(q => q.path.endsWith('/price') && !q.params.swapFeeBps), 'prices only, with no 0x fee: the router takes the 1%');

  // Under $5, or with no EVM wallet: refused.
  price[BULL] = 0.15;
  await assert.rejects(orders.prepare(account, { chain: 'base', kind: 'stop_loss', token: BULL, share_pct: 2 }), /at least \$5/);
  await assert.rejects(orders.prepare({ id: acct, wallet: null }, { chain: 'base', kind: 'stop_loss', token: BULL }), e => e.status === 409);

  // 2. Signed: another key's signature is refused; the user's opens it, and their wallet is asked to approve exactly these coins.
  await assert.rejects(orders.sign(account, p.order.id, { signature: await ethers.Wallet.createRandom().signTypedData(p.typed_data.domain, { Order: tx.TYPES.Order }, p.typed_data.message) }), /isn't your wallet's/);
  const signed = await orders.sign(account, p.order.id, { signature: await signFor(p) });
  assert.equal(signed.order.state, 'open');
  assert.equal(signed.calls.chain_id, '0x2105');
  assert.equal(signed.calls.calls.length, 1);
  assert.deepEqual(tx.ERC20.decodeFunctionData('approve', signed.calls.calls[0].data).map(String), [ethers.getAddress(ROUTER_BASE), (1000n * E18).toString()]);
  assert.equal(signed.calls.calls[0].to.toLowerCase(), BULL);
  chain.approve(BULL, owner, ROUTER_BASE, 1000n * E18); // the user's wallet sent it

  // 3. The price holds: nothing fires. It falls past the stop: it fires, and the executor fills it through 0x's AllowanceHolder.
  await orders.tick();
  assert.equal(chain.sent.length, 0);
  price[BULL] = 0.11; // 1,000 coins = $110 = 0.0367 ETH, under the 0.04 stop
  sellRate = 35n * 10n ** 12n; // 0x: 0.035 ETH for them, 0.03465 after the fee: above the floor
  await fresh();
  await orders.tick();
  assert.equal(chain.sent.length, 1, 'one fill sent');
  const fill1 = lastFill();
  assert.equal(fill1.sent.to.toLowerCase(), ROUTER_BASE);
  assert.equal(fill1.o.amountIn, 1000n * E18);
  assert.equal(fill1.f.amountIn, 1000n * E18);
  // 0x's own transaction for this sale, exactly as quoted (in 0x's real shape: test/helpers/zeroexQuotes.js).
  const quoted = zx.find(q => q.path.endsWith('/quote')).params;
  const zxData = require('./helpers/zeroexCall')({ taker: quoted.recipient || quoted.taker, sellToken: quoted.sellToken, sellAmount: quoted.sellAmount, buyToken: quoted.buyToken, minBuyAmount: String(35n * 10n ** 15n * 97n / 100n) });
  assert.deepEqual([fill1.f.venue.toLowerCase(), fill1.f.spender.toLowerCase(), fill1.f.venueCalldata, fill1.f.unwrapIn], [AH, AH, zxData, false]);
  assert.equal(fill1.f.minAmountOut, net(35n * 10n ** 15n * 97n / 100n), '0x\'s own minimum, after the fee, on top of the user\'s');
  const quoteCall = zx.find(q => q.path.endsWith('/quote'));
  assert.deepEqual([quoteCall.params.taker, quoteCall.params.sellToken, quoteCall.params.buyToken.toLowerCase()], [ROUTER_BASE, BULL, tx.NATIVE.toLowerCase()]);
  assert.equal(quoteCall.params.sellAmount, (1000n * E18).toString(), 'the fee is on the output: all of it is sold');
  const { rows: [sig] } = await db.query(`SELECT * FROM key_signatures WHERE purpose = $1`, [`meme_fill:${p.order.id}`]);
  assert.equal(sig.signer, exec.address.toLowerCase(), 'logged before signing');
  await orders.tick();
  assert.equal(chain.sent.length, 1, 'nothing more while a fill is in flight');

  // 4. Confirmed from the router's Filled event: the order is filled, and the user is told.
  const h1 = p.order.order_hash;
  const ev = tx.ROUTER.encodeEventLog('Filled', [h1, user.address, BULL, tx.NATIVE, 1000n * E18, 35n * 10n ** 13n, true, net(35n * 10n ** 15n)]);
  chain.receipts.set(ethers.keccak256(chain.sent[0].raw), { status: 1, logs: [{ address: ROUTER_BASE, ...ev }] });
  chain.filled.set(h1, 1000n * E18);
  await orders.tick();
  const l1 = await orders.list(account);
  const o1 = l1.orders.find(o => o.id === p.order.id);
  assert.equal(o1.state, 'filled');
  assert.equal(o1.delivered_native, '0.03465');
  assert.equal(o1.fills[0].state, 'confirmed');
  assert.match(o1.fills[0].tx_url, /^https:\/\/basescan\.org\/tx\/0x/);
  // RektBull Points: 30% of the fee the fill paid (0.00035 ETH at $3,000 = $1.05), at $0.10 a point, once.
  const pointsFor = async ref => (await db.query(`SELECT points::float AS p, fee_usd::float AS fee, source FROM reward_points WHERE ref = $1`, [ref])).rows;
  assert.deepEqual(await pointsFor(ethers.keccak256(chain.sent[0].raw)), [{ p: 3.15, fee: 1.05, source: 'order_fill' }]);
  await orders.tick();
  assert.equal((await pointsFor(ethers.keccak256(chain.sent[0].raw))).length, 1, 'once per fill');
  const { rows: alerts } = await db.query(`SELECT * FROM monitor_alerts WHERE account_id = $1 AND kind = 'meme_order'`, [acct]);
  assert.match(alerts.map(a => a.title).join(' | '), /Stop-loss on BULL \(Base\): sold/);
  assert.match(require('../src/alerts/format').message({ ...alerts[0], detail: alerts[0].detail }).url, /\/trade\?chain=base#evm-orders-card/);

  // 5. A take-profit that fires, but 0x quotes below the user's price: nothing is sent, and the user is told why.
  chain.approve(BULL, owner, ROUTER_BASE, 0n); // the fill used the approval up
  price[BULL] = 0.15; sellRate = 5n * 10n ** 13n; await fresh();
  const tp = await orders.prepare(account, { chain: 'base', kind: 'take_profit', token: BULL, share_pct: 50, take_pct: 50, slippage_pct: 3, days: 7 });
  const tps = await orders.sign(account, tp.order.id, { signature: await signFor(tp) });
  assert.deepEqual(tx.ERC20.decodeFunctionData('approve', tps.calls.calls[0].data)[1], 500n * E18, 'the filled stop-loss no longer counts');
  chain.approve(BULL, owner, ROUTER_BASE, 500n * E18);
  price[BULL] = 0.25; await fresh(); // worth 0.0417 ETH: over the 0.0375 target
  sellRate = 6n * 10n ** 13n; // but 0x pays only 0.03 ETH for the 500, under the 0.0360 floor
  await orders.tick();
  assert.equal(chain.sent.length, 1, 'not sent below the floor');
  let row = (await orders.list(account)).orders.find(o => o.id === tp.order.id);
  assert.equal(row.state, 'triggered');
  assert.match(row.last_error, /below the floor/);
  // 0x quotes enough, but the router itself would refuse (its BelowLimit, in the call first): still not sent.
  sellRate = 8n * 10n ** 13n;
  chain.onFill = () => { throw chain.revert('BelowLimit', [1n, 2n]); };
  await db.query(`UPDATE meme_orders SET next_attempt_at = now() WHERE id = $1`, [tp.order.id]);
  await orders.tick();
  assert.equal(chain.sent.length, 1);
  row = (await orders.list(account)).orders.find(o => o.id === tp.order.id);
  assert.match(row.last_error, /router's BelowLimit/);
  const { rows: below } = await db.query(`SELECT title FROM monitor_alerts WHERE account_id = $1 AND title LIKE '%can''t fill at your floor%'`, [acct]);
  assert.equal(below.length, 1, 'told once');
  chain.onFill = null;

  // 6. A Meme Watch exit needs Meme Watch on; a critical alert fires it. The emergency stop then holds every fill.
  await assert.rejects(orders.prepare(account, { chain: 'base', kind: 'meme_watch_exit', token: BULL, share_pct: 50 }), /Switch on Meme Watch/);
  await db.query(`INSERT INTO agent_settings (account_id, agent, enabled) VALUES ($1, 'meme_watch', true)`, [acct]);
  price[BULL] = 0.15; sellRate = 5n * 10n ** 13n; await fresh();
  const mw = await orders.prepare(account, { chain: 'base', kind: 'meme_watch_exit', token: BULL, share_pct: 50, floor_pct: 50 });
  assert.equal(mw.order.trigger_native, null);
  const mws = await orders.sign(account, mw.order.id, { signature: await signFor(mw) });
  assert.deepEqual(tx.ERC20.decodeFunctionData('approve', mws.calls.calls[0].data)[1], 1000n * E18, 'the approval covers every live order on the coin');
  assert.equal(await orders.memeWatchSignal('base', BULL.toUpperCase().replace('0X', '0x'), { source: 'test', alert: 'insiders selling' }), 1);
  assert.equal(await orders.memeWatchSignal('solana', BULL, {}), 0);
  await require('../src/admin/stops').set('auto_trading', true, { wallet: 'admin', reason: 'test' });
  assert.deepEqual(await orders.tick(), { stopped: true });
  assert.equal(chain.sent.length, 1, 'nothing filled while stopped');
  await require('../src/admin/stops').set('auto_trading', false, { wallet: 'admin', reason: 'test' });

  // 7. Cancelling: the router's cancel from the user's wallet (no revoke while another order needs the approval), read back.
  const c1 = await orders.cancel(account, mw.order.id);
  assert.equal(c1.calls.length, 1);
  assert.equal(c1.revokes_approval, false);
  assert.equal(tx.ROUTER.parseTransaction({ data: c1.calls[0].data }).name, 'cancel');
  chain.cancelled.add(mw.order.order_hash);
  // The once-a-minute read-back sees it: one Multicall3 call for every live order on the chain, not three an order.
  chain.calls.length = 0;
  await orders._reconcile({ force: true });
  assert.deepEqual(chain.calls.map(c => c.to), [MULTICALL3], 'one call for every live order');
  const after = (await orders.list(account)).orders;
  assert.equal(after.find(o => o.id === mw.order.id).state, 'cancelled');
  assert.equal(after.find(o => o.id === tp.order.id).state, 'triggered', 'the other order is untouched');
  assert.equal((await orders.refresh(account, mw.order.id)).state, 'cancelled');
  const c2 = await orders.cancel(account, tp.order.id);
  assert.equal(c2.revokes_approval, true, 'the last order on the coin: its approval revoked');
  assert.deepEqual(tx.ERC20.decodeFunctionData('approve', c2.calls[1].data).map(String), [ethers.getAddress(ROUTER_BASE), '0']);
  // Every order at once: a new epoch kills them all.
  const all = await orders.cancelAll(account, { chain: 'base' });
  assert.equal(tx.ROUTER.parseTransaction({ data: all.calls[0].data }).name, 'cancelAll');
  chain.epoch.set(owner, 1n);
  assert.equal((await orders.refresh(account, tp.order.id)).state, 'cancelled');
  // A prepared order never signed just goes.
  const never = await orders.prepare(account, { chain: 'base', kind: 'stop_loss', token: BULL });
  assert.deepEqual((await orders.cancel(account, never.order.id)).done, true);
  // An old signature is refused once the user has cancelled everything since.
  chain.epoch.set(owner, 0n);
  const stale = await orders.prepare(account, { chain: 'base', kind: 'stop_loss', token: BULL });
  chain.epoch.set(owner, 1n);
  await assert.rejects(orders.sign(account, stale.order.id, { signature: await signFor(stale) }), /cancelled all your orders/);

  // 8. A limit buy on BNB Chain, on a four.meme curve: the buy checks, the wrapping and approval, and a fill on the curve itself.
  chain.native.set(owner, E18);
  // High risks are confirmed by id, as on the Trade desk: a blanket yes is a 400, a risk not confirmed is asked again.
  const lbBody = { chain: 'bsc', kind: 'limit_buy', token: FOUR, spend: 0.05, dip_pct: 20, slippage_pct: 3 };
  for (const kind of ['limit_buy', 'stop_loss']) {
    await assert.rejects(orders.prepare(account, { ...lbBody, kind, acknowledge_risks: true }), err => err.status === 400 && /list of risk ids/.test(err.message));
  }
  await assert.rejects(orders.prepare(account, { ...lbBody, acknowledge_risks: [7] }), err => err.status === 400);
  dd.quickCheck = async () => ({ verdict: 'high', flags: [{ id: 'mint', severity: 'high', title: 'Its supply can still be increased' }, { id: 'owner', severity: 'high', title: 'Its owner can change its rules' }] });
  await assert.rejects(orders.prepare(account, lbBody), err => err.needsAcknowledgement && err.risks.map(r => r.id).join() === 'mint,owner');
  await assert.rejects(orders.prepare(account, { ...lbBody, acknowledge_risks: ['mint'] }), err => err.needsAcknowledgement && err.risks.map(r => r.id).join() === 'owner' && /found 1 high risk: Its owner can change its rules\./.test(err.message));
  const acked = await orders.prepare(account, { ...lbBody, acknowledge_risks: ['mint', 'owner'] });
  assert.match(acked.checks.find(c => c.check === 'token_risk').detail, /you confirmed 2 high risks/);
  await orders.cancel(account, acked.order.id);
  dd.quickCheck = async () => ({ verdict: 'low', flags: [] });
  // Each of the launch check's flags is its own risk: a bundle confirmed doesn't cover another found since.
  const bundle = funder => ({ id: `bundle:${funder}`, severity: 'high', title: `A bundle funded from ${funder} bought 12% of the supply at launch`, source: 'Block explorer and RPC' });
  let launchFlags = [bundle('0xaa')];
  launches.forTrade = async () => ({ young: true, risk: 'confirm', detail: 'launched 2 hours ago (test)', flags: launchFlags });
  await assert.rejects(orders.prepare(account, lbBody), err => err.needsAcknowledgement && err.risks.map(r => r.id).join() === 'bundle:0xaa');
  launchFlags = [bundle('0xaa'), bundle('0xbb')];
  await assert.rejects(orders.prepare(account, { ...lbBody, acknowledge_risks: ['bundle:0xaa'] }), err => err.needsAcknowledgement && err.risks.map(r => r.id).join() === 'bundle:0xbb');
  const bothBundles = await orders.prepare(account, { ...lbBody, acknowledge_risks: ['bundle:0xaa', 'bundle:0xbb'] });
  await orders.cancel(account, bothBundles.order.id);
  launches.forTrade = async () => ({ young: false, risk: 'ok', detail: 'old enough' });
  const lb = await orders.prepare(account, lbBody);
  assert.equal(lb.order.spend_native, '0.05');
  assert.equal(lb.order.coins_when_placed, 990, '0.0495 BNB after the fee, at 20,000 a BNB');
  assert.equal(lb.order.trigger_coins, 1237.5);
  assert.match(lb.worst_case[0], /your 0\.05 WBNB buys 1,200\.38 FOUR/);
  assert.match(lb.notes.join(' '), /four\.meme curve/);
  assert.ok(lb.checks.some(c => c.check === 'sell_back' && /four\.meme/.test(c.source)));
  assert.equal(lb.typed_data.message.tokenIn, ethers.getAddress(WBNB));
  const lbs = await orders.sign(account, lb.order.id, { signature: await signFor(lb) });
  assert.deepEqual(lbs.calls.calls.map(c => c.to.toLowerCase()), [WBNB, WBNB], 'wrap, then approve');
  assert.equal(BigInt(lbs.calls.calls[0].value), 5n * 10n ** 16n);
  chain.hold(WBNB, owner, 5n * 10n ** 16n);
  chain.approve(WBNB, owner, ROUTER_BSC, 5n * 10n ** 16n);
  price[FOUR] = 0.023; fourRate = 26000n; await fresh(); // 0.0495 BNB buys 1,291 now: over the 1,237.5 limit
  await orders.tick();
  assert.equal(chain.sent.length, 2);
  const fill2 = lastFill();
  assert.equal(fill2.sent.to.toLowerCase(), ROUTER_BSC);
  assert.equal(fill2.sent.chainId, 56n);
  assert.deepEqual([fill2.f.venue.toLowerCase(), fill2.f.spender.toLowerCase(), fill2.f.unwrapIn], [TM2, TM2, true], 'on the curve, paid in BNB the router unwraps');
  const buyArgs = lp.TOKEN_MANAGER.decodeFunctionData('buyTokenAMAP', fill2.f.venueCalldata);
  assert.deepEqual([buyArgs[0].toLowerCase(), buyArgs[1], buyArgs[2]], [FOUR, 495n * 10n ** 14n, tx.minimumFor(fill2.o.minAmountOut, fill2.f.amountIn, fill2.o.amountIn)], 'the curve\'s own minimum is the user\'s limit');
  const { rows: [pub] } = await db.query(`SELECT sent_via, relays FROM meme_order_fills WHERE order_id = $1`, [lb.order.id]);
  assert.deepEqual([pub.sent_via, pub.relays], ['public', null], 'no privacy RPCs set: the usual way');
  const lbHash = (await orders.list(account)).orders.find(o => o.id === lb.order.id).order_hash;
  const lbEv = tx.ROUTER.encodeEventLog('Filled', [lbHash, user.address, WBNB, FOUR, 5n * 10n ** 16n, 5n * 10n ** 14n, false, 1287n * E18]);
  chain.receipts.set(ethers.keccak256(chain.sent[1].raw), { status: 1, logs: [{ address: ROUTER_BSC, ...lbEv }] });
  chain.filled.set(lbHash, 5n * 10n ** 16n);
  // A price that can't be read: no Points for this fill, and the fill is confirmed all the same.
  const usdWas = prices.usdPrice;
  prices.usdPrice = async () => { throw new Error('DefiLlama is down'); };
  await orders.tick();
  prices.usdPrice = usdWas;
  assert.equal((await orders.list(account)).orders.find(o => o.id === lb.order.id).state, 'filled');
  assert.deepEqual(await pointsFor(ethers.keccak256(chain.sent[1].raw)), [], 'not rebated, never blocking');

  // 9. Privately on BNB Chain (privateSend.js): each fill to both privacy RPCs and not to the public mempool, the
  //    executor's nonce tracked past the chain's own count, the same transaction the usual way once it hasn't landed,
  //    and nothing ever waiting on a relay.
  const privateSend = require('../src/trade/privateSend');
  env.memePrivateSend = { bsc: ['https://rpc.48.club', 'https://bsc.blockrazor.xyz/fullprivacy'] };
  const relayed = [];
  let relayAnswer = () => ({ jsonrpc: '2.0', id: 1, result: '0x' });
  privateSend._setTransport(async (url, body) => { relayed.push({ url, method: body.method, raw: body.params[0] }); return relayAnswer(url); });
  t.after(() => privateSend._setTransport(async () => { throw new Error('no network in tests'); }));
  chain.pendingNonce.set(56, 5); // what the chain's public RPC counts for the executor
  const buys = [];
  for (const spend of [0.02, 0.021]) {
    const b = await orders.prepare(account, { chain: 'bsc', kind: 'limit_buy', token: FOUR, spend, dip_pct: 20, slippage_pct: 3 });
    await orders.sign(account, b.order.id, { signature: await signFor(b) });
    buys.push(b.order.id);
  }
  chain.hold(WBNB, owner, 10n ** 17n);
  chain.approve(WBNB, owner, ROUTER_BSC, 10n ** 17n);
  price[FOUR] = 0.016; fourRate = 40000n; await fresh();
  await orders.tick();
  assert.equal(chain.sent.length, 2, 'not to the public mempool');
  assert.equal(relayed.length, 4, 'each fill to both privacy RPCs');
  assert.ok(relayed.every(r => r.method === 'eth_sendRawTransaction'));
  assert.deepEqual(relayed.map(r => r.url), [...env.memePrivateSend.bsc, ...env.memePrivateSend.bsc]);
  assert.equal(relayed[0].raw, relayed[1].raw, 'the same signed transaction to each: only one can land');
  const nonces = [relayed[0], relayed[2]].map(r => ethers.Transaction.from(r.raw).nonce);
  assert.deepEqual(nonces, [5, 6], 'the second fill\'s nonce comes after the first, which the chain\'s RPC can\'t see');
  const fillsOf = async () => (await db.query(`SELECT f.order_id, f.state, f.sent_via, f.relays, f.nonce, f.public_at, f.public_retry, f.raw_tx, f.error FROM meme_order_fills f WHERE f.order_id = ANY($1::bigint[]) ORDER BY f.state DESC, f.nonce, f.id`, [buys])).rows;
  let pf = await fillsOf();
  assert.deepEqual(pf.map(f => [f.state, f.sent_via, f.relays, Number(f.nonce)]), [['sent', 'private', ['48 Club', 'BlockRazor'], 5], ['sent', 'private', ['48 Club', 'BlockRazor'], 6]]);
  await orders.tick();
  assert.equal(chain.sent.length, 2, 'within the grace period: still only private');
  // Not landed after the grace period (the later one, nonce 6): the same signed transaction the usual way.
  const [low, high] = pf; // nonces 5 and 6
  await db.query(`UPDATE meme_order_fills SET created_at = now() - interval '20 seconds' WHERE order_id = $1`, [high.order_id]);
  // RektBull's emergency stop holds every fill: under it, not even the first send the usual way (a new send: the relays
  // may never have taken it).
  {
    const stops = require('../src/admin/stops'), admin = { wallet: 'admin', reason: 'test' };
    await stops.set('auto_trading', true, admin);
    try { await orders._confirmFills(); } finally { await stops.set('auto_trading', false, admin); }
    assert.equal(chain.sent.length, 2, 'not sent the usual way under the stop');
    assert.ok(!(await fillsOf()).find(f => f.order_id === high.order_id).public_at, 'nor marked as maybe sent');
  }
  // Claimed, the attempt stays due a retry until its outcome is recorded: one cut short (the worker stopped mid-send)
  // is tried again at the next pass, not taken as sent.
  let during;
  orders._setProvider(name => {
    const p = chain.provider(orders.CHAINS[name].chainId), q = Object.create(p);
    q.broadcastTransaction = async raw => { if (raw === high.raw_tx) during = (await fillsOf()).find(f => f.order_id === high.order_id); return p.broadcastTransaction(raw); };
    return q;
  });
  try { await orders.tick(); } finally { orders._setProvider(name => chain.provider(orders.CHAINS[name].chainId)); }
  assert.ok(during && during.public_at && during.public_retry === true, 'while it\'s being sent: due a retry, should the worker stop here');
  assert.equal((await fillsOf()).find(f => f.order_id === high.order_id).public_retry, false, 'sent: no retry');
  assert.equal(chain.sent.length, 3);
  assert.equal(chain.sent[2].raw, high.raw_tx, 'the same transaction, so the same hash and nonce');
  pf = await fillsOf();
  assert.ok(pf[1].public_at && !pf[0].public_at);
  // The usual way can't be reached for the earlier one: that says nothing about it, nor about the later one. Both stay
  // sent, and it's sent the usual way again at the next pass.
  chain.onBroadcast = raw => { if (raw === low.raw_tx) throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED' }); };
  await db.query(`UPDATE meme_order_fills SET created_at = now() - interval '20 seconds' WHERE order_id = $1`, [low.order_id]);
  await orders.tick();
  pf = await fillsOf();
  assert.deepEqual(pf.map(f => [f.state, !!f.public_at, f.public_retry]), [['sent', true, true], ['sent', true, false]], 'an RPC that can\'t be reached fails nothing; the earlier one stays marked as maybe sent, due a retry');
  // RektBull's emergency stop holds every fill: one due a retry isn't sent again while it's on.
  {
    const stops = require('../src/admin/stops'), admin = { wallet: 'admin', reason: 'test' };
    const hold = chain.onBroadcast;
    let retried = 0;
    chain.onBroadcast = raw => { if (raw === low.raw_tx) retried++; return hold(raw); };
    await stops.set('auto_trading', true, admin);
    try { await orders.tick(); } finally { await stops.set('auto_trading', false, admin); chain.onBroadcast = hold; }
    assert.equal(retried, 0, 'not sent again under the stop');
    assert.ok((await fillsOf()).find(f => f.order_id === low.order_id).public_retry, 'still due its retry once the stop is off');
    // Read at each retry, not once a pass: a stop that comes on while the pass waits on a receipt holds it too.
    retried = 0;
    chain.onBroadcast = raw => { if (raw === low.raw_tx) retried++; return hold(raw); };
    orders._setProvider(name => {
      const p = chain.provider(orders.CHAINS[name].chainId), q = Object.create(p);
      q.getTransactionReceipt = async h => { await stops.set('auto_trading', true, admin); return p.getTransactionReceipt(h); };
      return q;
    });
    try { await orders._confirmFills(); } finally {
      orders._setProvider(name => chain.provider(orders.CHAINS[name].chainId));
      await stops.set('auto_trading', false, admin); chain.onBroadcast = hold;
    }
    assert.equal(retried, 0, 'not sent again once the stop came on during the pass');
    assert.ok((await fillsOf()).find(f => f.order_id === low.order_id).public_retry, 'still due its retry');
  }
  // The usual way refuses the earlier one: it can't land, nor can the later, whose nonce comes after it. Both are filled again.
  // The later one is due a retry too: once the earlier one's refusal fails it in this same pass, it isn't sent again.
  // Another account's fill (an executor before or after a change of key) at a later nonce has a nonce sequence of its
  // own: the refusal fails none of it, and it doesn't count for this executor's next nonce.
  const theirs = await ethers.Wallet.createRandom().signTransaction({ to: ROUTER_BSC, value: 0n, nonce: 40, chainId: 56, gasLimit: 21_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, type: 2 });
  const { rows: [other] } = await db.query(
    `INSERT INTO meme_order_fills (order_id, tx_hash, amount_in, nonce, raw_tx, sent_via) VALUES ($1, $2, 1, 40, $3, 'public') RETURNING id`,
    [low.order_id, ethers.keccak256(theirs), theirs]);
  let staleSent = 0;
  chain.onBroadcast = raw => { if (raw === high.raw_tx) staleSent++; if (raw === low.raw_tx) throw new Error('insufficient funds for gas * price + value'); };
  await db.query(`UPDATE meme_order_fills SET created_at = now() - interval '20 seconds' WHERE order_id = $1`, [low.order_id]);
  await db.query(`UPDATE meme_order_fills SET public_retry = true WHERE order_id = $1 AND state = 'sent'`, [high.order_id]);
  await orders.tick();
  assert.equal(staleSent, 0, 'a fill failed earlier in the pass isn\'t sent again');
  chain.onBroadcast = null;
  pf = await fillsOf();
  const gone = pf.filter(f => f.state === 'failed');
  assert.deepEqual(gone.map(f => [f.order_id, Number(f.nonce)]), [[low.order_id, 5], [high.order_id, 6]]);
  assert.match(gone[0].error, /didn't land privately and the usual way refused it: insufficient funds/);
  assert.match(gone[1].error, /an earlier fill from RektBull's executor didn't go through/);
  assert.equal((await db.query(`SELECT state FROM meme_order_fills WHERE id = $1`, [other.id])).rows[0].state, 'sent', 'another account\'s fill isn\'t failed by this one\'s refusal');
  await db.query(`DELETE FROM meme_order_fills WHERE id = $1`, [other.id]);
  // A fill the refusal failed can still land: a node held it, and the fill again at its nonce came first, filling the gap
  // (OPEN_ITEMS 12). For 30 minutes the confirmation pass reads it again and, if it landed, records it as any fill.
  {
    const recheckOf = async () => (await db.query(`SELECT id, tx_hash, state, error, recheck_until FROM meme_order_fills WHERE state <> 'sent' AND order_id = ANY($1::bigint[]) ORDER BY nonce`, [buys])).rows;
    let [lowF, highF] = await recheckOf();
    assert.ok(lowF.recheck_until && highF.recheck_until, 'both read again for a while: the refused one and the one after it');
    assert.ok(new Date(highF.recheck_until) - Date.now() > 29 * 60_000, 'for 30 minutes');
    const { rows: [ho] } = await db.query(`SELECT order_hash, delivered, filled_in FROM meme_orders WHERE id = $1`, [high.order_id]);
    const late = tx.ROUTER.encodeEventLog('Filled', [ho.order_hash, user.address, WBNB, FOUR, 10n ** 15n, 10n ** 13n, false, 30n * E18]);
    chain.receipts.set(highF.tx_hash, { status: 1, logs: [{ address: ROUTER_BSC, ...late }] });
    chain.filled.set(ho.order_hash, 10n ** 15n);
    // Past its 30 minutes, the refused one is read no more, even if it had landed (it can't have: its nonce went to another).
    await db.query(`UPDATE meme_order_fills SET recheck_until = now() - interval '1 second' WHERE id = $1`, [lowF.id]);
    chain.receipts.set(lowF.tx_hash, { status: 1, logs: [{ address: ROUTER_BSC, ...late }] });
    // A receipt that can't be read decides nothing (the chain's other fills wait), nor does a router read that fails
    // after it: the fill stays failed and due its recheck, its order untouched, and is recorded at a later pass.
    for (const broken of ['getTransactionReceipt', 'call']) {
      let asked = 0;
      orders._setProvider(name => {
        const q = Object.create(chain.provider(orders.CHAINS[name].chainId));
        q[broken] = async () => { asked++; throw new Error('invalid JSON-RPC response'); };
        return q;
      });
      try {
        if (broken === 'call') await assert.rejects(orders._confirmFills(), /invalid JSON-RPC/);
        else await orders._confirmFills();
      } finally {
        orders._setProvider(name => chain.provider(orders.CHAINS[name].chainId));
      }
      assert.ok(asked >= 1, broken);
      if (broken === 'getTransactionReceipt') assert.equal(asked, 1, 'one unreadable receipt: the chain\'s other fills wait for the next pass');
      const [, h] = await recheckOf();
      assert.deepEqual([h.state, !!h.recheck_until], ['failed', true], `${broken} failing: still failed and due its recheck`);
      const { rows: [same] } = await db.query(`SELECT delivered FROM meme_orders WHERE id = $1`, [high.order_id]);
      assert.equal(same.delivered, ho.delivered, `${broken} failing: its order untouched`);
    }
    await orders._confirmFills();
    await orders._confirmFills(); // once only
    [lowF, highF] = await recheckOf();
    assert.deepEqual([highF.state, highF.error, highF.recheck_until], ['confirmed', null, null], 'landed after all: recorded');
    assert.equal(lowF.state, 'failed', 'past its 30 minutes: not read');
    chain.receipts.delete(lowF.tx_hash);
    const { rows: [hn] } = await db.query(`SELECT delivered, filled_in FROM meme_orders WHERE id = $1`, [high.order_id]);
    assert.deepEqual([BigInt(hn.delivered) - BigInt(ho.delivered), BigInt(hn.filled_in)], [30n * E18, 10n ** 15n], 'its delivery counted once, and the router\'s filled amount');
    const { rows: told } = await db.query(`SELECT title FROM monitor_alerts WHERE dedupe_key LIKE $1`, [`%:fill:${highF.tx_hash}`]);
    assert.equal(told.length, 1, 'the user is told of it, once');
    // One that reverted, or holds no fill of its order, is read no more and stays failed.
    await db.query(`UPDATE meme_order_fills SET state = 'failed', recheck_until = now() + interval '30 minutes' WHERE id = $1`, [lowF.id]);
    chain.receipts.set(lowF.tx_hash, { status: 0, logs: [] });
    await orders._confirmFills();
    const [gone2] = await recheckOf();
    assert.deepEqual([gone2.state, gone2.recheck_until], ['failed', null], 'reverted: read no more');
    chain.receipts.delete(lowF.tx_hash);
  }
  assert.deepEqual(pf.filter(f => f.state === 'sent' && f.raw_tx !== theirs).map(f => [f.order_id, Number(f.nonce), f.sent_via]), [[high.order_id, 5, 'private']],
    'the later one is filled again at once, its nonce counted again from the chain (not past the other account\'s 40)');
  // Both privacy RPCs refuse: the usual way at once, never held.
  relayAnswer = () => ({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'rejected' } });
  await db.query(`UPDATE meme_orders SET next_attempt_at = now() WHERE id = $1`, [low.order_id]);
  const before = chain.sent.length;
  await orders.tick();
  assert.equal(chain.sent.length, before + 1, 'refused by every privacy RPC: sent the usual way at once');
  assert.equal(ethers.Transaction.from(chain.sent[before].raw).nonce, 6);
  const [refused] = (await fillsOf()).filter(f => f.state === 'sent' && f.order_id === low.order_id);
  assert.ok(refused.public_at && refused.relays === null);
  {
    const newest = async () => (await db.query(`SELECT id, state, error, public_at, public_retry FROM meme_order_fills WHERE order_id = $1 ORDER BY id DESC LIMIT 1`, [low.order_id])).rows[0];
    await db.query(`DELETE FROM meme_order_fills WHERE raw_tx = $1`, [refused.raw_tx]); // (out of the way: the next is the same fill)
    // RektBull's emergency stop comes on while the privacy RPCs are asked: read again after them, so the fill isn't sent
    // the usual way; every relay refused it, so it's failed.
    const stops = require('../src/admin/stops'), admin = { wallet: 'admin', reason: 'test' };
    relayAnswer = async () => { await stops.set('auto_trading', true, admin); return { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'rejected' } }; };
    await db.query(`UPDATE meme_orders SET next_attempt_at = now() WHERE id = $1`, [low.order_id]);
    let sentNow = chain.sent.length;
    try { await orders.tick(); } finally { await stops.set('auto_trading', false, admin); }
    assert.equal(chain.sent.length, sentNow, 'not sent the usual way once the stop came on');
    let f = await newest();
    assert.equal(f.state, 'failed');
    assert.match(f.error || '', /every privacy RPC refused it, and RektBull's emergency stop is on/);
    await db.query(`DELETE FROM meme_order_fills WHERE id = $1`, [f.id]);
    // The usual way can't be reached after the relays refused it: a relay or the node may have it. Kept as sent and due
    // a retry (confirmFills sends it again while it's under 30 minutes old), not failed.
    relayAnswer = () => ({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'rejected' } });
    chain.onBroadcast = () => { throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED' }); };
    await db.query(`UPDATE meme_orders SET next_attempt_at = now() WHERE id = $1`, [low.order_id]);
    try { await orders.tick(); } finally { chain.onBroadcast = null; }
    f = await newest();
    assert.ok(f.state === 'sent' && f.public_at && f.public_retry, `kept, due a retry: ${JSON.stringify(f)}`);
    await db.query(`DELETE FROM meme_order_fills WHERE id = $1`, [f.id]);
    // Refused the usual way with the node's "already known" only in the error's inner reply (as ethers reports it): the
    // node has it, so it's kept as sent, not failed.
    const knownErr = () => Object.assign(new Error('could not coalesce error'), { shortMessage: 'could not coalesce error', info: { error: { code: -32000, message: 'already known' } } });
    chain.onBroadcast = () => { throw knownErr(); };
    await db.query(`UPDATE meme_orders SET next_attempt_at = now() WHERE id = $1`, [low.order_id]);
    try { await orders.tick(); } finally { chain.onBroadcast = null; }
    f = await newest();
    assert.ok(f.state === 'sent' && f.public_at && !f.public_retry, `already known: kept as sent (${JSON.stringify(f)})`);
    await db.query(`DELETE FROM meme_order_fills WHERE id = $1`, [f.id]);
    // Sent the usual way, and the database write after it fails: not taken for the node's refusal, so not failed.
    {
      const q0 = db.query;
      db.query = function (sql, ...rest) { if (/SET public_retry = false WHERE tx_hash/.test(sql)) { db.query = q0; return Promise.reject(new Error('the database went away')); } return q0.call(this, sql, ...rest); };
      await db.query(`UPDATE meme_orders SET next_attempt_at = now() WHERE id = $1`, [low.order_id]);
      sentNow = chain.sent.length;
      try { await orders.tick().catch(() => null); } finally { db.query = q0; }
      assert.equal(chain.sent.length, sentNow + 1, 'sent the usual way');
      f = await newest();
      assert.equal(f.state, 'sent', 'sent: a failed write after it doesn\'t fail it');
      await db.query(`DELETE FROM meme_order_fills WHERE id = $1`, [f.id]);
    }
    // confirmFills, sending a private fill the usual way after the grace period:
    relayAnswer = () => ({ jsonrpc: '2.0', id: 1, result: '0x' });
    await db.query(`UPDATE meme_orders SET next_attempt_at = now() WHERE id = $1`, [low.order_id]);
    await orders.tick();
    f = await newest();
    assert.ok(f.state === 'sent' && !f.public_at, 'a fill the relays took');
    const due = () => db.query(`UPDATE meme_order_fills SET state = 'sent', error = NULL, public_at = NULL, public_retry = false, created_at = now() - interval '20 seconds' WHERE id = $1`, [f.id]);
    // "already known" only in the inner reply: kept as sent.
    await due();
    chain.onBroadcast = () => { throw knownErr(); };
    try { await orders._confirmFills(); } finally { chain.onBroadcast = null; }
    let g = await newest();
    assert.ok(g.state === 'sent' && g.public_at && !g.public_retry, `already known: kept as sent (${JSON.stringify(g)})`);
    // Sent, and the database write after it fails: not failed.
    await due();
    {
      const q0 = db.query;
      db.query = function (sql, ...rest) { if (/SET public_retry = false WHERE id/.test(sql)) { db.query = q0; return Promise.reject(new Error('the database went away')); } return q0.call(this, sql, ...rest); };
      try { await orders._confirmFills().catch(() => null); } finally { db.query = q0; }
    }
    assert.equal((await newest()).state, 'sent', 'sent: a failed write after it doesn\'t fail it');
    // Refused, and the pass cut short while recording that: still due a retry (the mark is cleared only after the outcome
    // is recorded), not taken as sent.
    await due();
    chain.onBroadcast = () => { throw new Error('insufficient funds for gas * price + value'); };
    {
      const q0 = db.query;
      db.query = function (sql, ...rest) { if (/SET state = 'failed', error = \$2, recheck_until = .* WHERE id = \$1/.test(sql)) return Promise.reject(new Error('the worker stopped')); return q0.call(this, sql, ...rest); };
      try { await orders._confirmFills().catch(() => null); } finally { db.query = q0; chain.onBroadcast = null; }
    }
    g = await newest();
    assert.ok(g.state === 'sent' && g.public_at && g.public_retry, `cut short: due a retry at the next pass (${JSON.stringify(g)})`);
    // A receipt read that errs in any way decides nothing: one past 30 minutes isn't failed on an error.
    await db.query(`UPDATE meme_order_fills SET public_at = now(), public_retry = false, created_at = now() - interval '31 minutes' WHERE id = $1`, [f.id]);
    orders._setProvider(name => { const q = Object.create(chain.provider(orders.CHAINS[name].chainId)); q.getTransactionReceipt = async () => { throw new Error('invalid JSON-RPC response'); }; return q; });
    try { await orders._confirmFills(); } finally { orders._setProvider(name => chain.provider(orders.CHAINS[name].chainId)); }
    assert.equal((await newest()).state, 'sent', 'not failed on a receipt that couldn\'t be read');
    await db.query(`DELETE FROM meme_order_fills WHERE id = $1`, [f.id]);
  }
  assert.ok([...require('../src/providers/usage')._counts.keys()].some(k => k.startsWith('private-send:rpc.48.club|')), 'every relay call counted');

  // 10. A trailing stop on Base (exitRules.trail): it starts 20% under the value now and follows it up, raised only by
  //     a value seen on two checks in a row (a one-check spike doesn't move it), never down; the signed floor stays.
  const near = (x, want) => assert.ok(Math.abs(Number(x) - want) < 1e-6, `${x} is about ${want}`);
  price[BULL] = 0.15; sellRate = 5n * 10n ** 13n; await fresh(); // 1,000 BULL = 0.05 ETH
  const ts = await orders.prepare(account, { chain: 'base', kind: 'stop_loss', token: BULL, trail_pct: 20, floor_pct: 40 });
  assert.deepEqual(ts.terms, { trail_pct: 20, floor_pct: 40 });
  assert.deepEqual([ts.order.trigger_native, ts.order.floor_native, ts.order.trail_pct, ts.order.peak_native], ['0.04', '0.0297', 20, '0.05']);
  assert.match(ts.notes[0], /^This stop trails: it starts at 0\.04 ETH \(20% under their value now\).*Your floor \(0\.0297 ETH\) doesn't move/);
  assert.equal(ts.typed_data.message.minAmountOut, (297n * 10n ** 14n).toString(), 'the floor is what\'s signed');
  await assert.rejects(orders.prepare(account, { chain: 'base', kind: 'stop_loss', token: BULL, trail_pct: 30, floor_pct: 25 }), /floor must be below where the trailing stop starts/);
  await orders.sign(account, ts.order.id, { signature: await signFor(ts) });
  chain.approve(BULL, owner, ROUTER_BASE, 1000n * E18);
  const trailOf = async () => (await orders.list(account)).orders.find(o => o.id === ts.order.id);
  const at = async usdPrice => { price[BULL] = usdPrice; await fresh(); await orders.tick(); return trailOf(); };
  let tr = await at(0.15);
  assert.deepEqual([tr.trigger_native, tr.peak_native], ['0.04', '0.05']);
  tr = await at(0.3); // worth 0.1 ETH, once: not yet
  near(tr.trigger_native, 0.04);
  tr = await at(0.3); // twice: the stop follows, to 20% under 0.1
  near(tr.peak_native, 0.1); near(tr.trigger_native, 0.08);
  tr = await at(0.9); // a one-check spike to 0.3 ETH: ignored
  near(tr.peak_native, 0.1);
  tr = await at(0.27); // down a little (0.09): above the stop, which doesn't come down
  near(tr.trigger_native, 0.08); assert.equal(tr.state, 'open');
  const sentBefore = chain.sent.length;
  sellRate = 7n * 10n ** 13n; // 0x pays 0.07 ETH, well over the 0.0297 floor
  tr = await at(0.21); // 0.07 ETH: under the stop at 0.08
  assert.equal(tr.state, 'triggered');
  near(tr.trigger_reason.trigger_native, 0.08);
  assert.equal(chain.sent.length, sentBefore + 1, 'filled');
  const tsEv = tx.ROUTER.encodeEventLog('Filled', [ts.order.order_hash, user.address, BULL, tx.NATIVE, 1000n * E18, 7n * 10n ** 14n, true, net(7n * 10n ** 16n)]);
  chain.receipts.set(ethers.keccak256(chain.sent[sentBefore].raw), { status: 1, logs: [{ address: ROUTER_BASE, ...tsEv }] });
  chain.filled.set(ts.order.order_hash, 1000n * E18);
  await orders.tick();
  assert.equal((await trailOf()).state, 'filled');

  // 11. Take-profits in steps: one router order a step, each its part of the share; one approval for all of them once the last is signed.
  price[BULL] = 0.15; sellRate = 5n * 10n ** 13n; await fresh();
  chain.approve(BULL, owner, ROUTER_BASE, 0n);
  const lad = await orders.prepare(account, { chain: 'base', kind: 'take_profit', token: BULL, share_pct: 90, slippage_pct: 3, steps: [{ take_pct: 100, part_pct: 50 }, { take_pct: 200, part_pct: 50 }] });
  assert.equal(lad.steps.length, 2);
  assert.deepEqual(lad.orders.map(o => [o.amount_whole, o.step, o.steps, o.trigger_native]), [[450, 1, 2, '0.045'], [450, 2, 2, '0.0675']], '450 coins each (half of 90%), at +100% and +200% of their 0.0225 ETH');
  assert.ok(lad.orders.every(o => o.ladder === lad.ladder));
  assert.match(lad.notes[0], /^2 take-profits on BULL, placed together: 450 BULL when their value is up 100% \(step 1\); 450 BULL when their value is up 200% \(step 2\)/);
  assert.match(lad.worst_case[0], /^Step 1\. Worst case/);
  assert.match(lad.worst_case[1], /^Step 2\. Worst case/);
  const s1 = await orders.sign(account, lad.steps[0].order.id, { signature: await signFor(lad.steps[0]) });
  const s2 = await orders.sign(account, lad.steps[1].order.id, { signature: await signFor(lad.steps[1]) });
  assert.equal(s1.order.state, 'open'); assert.equal(s2.order.state, 'open');
  assert.deepEqual(tx.ERC20.decodeFunctionData('approve', s2.calls.calls[0].data)[1], 900n * E18, 'the last signature\'s approval covers both steps');
  // Steps that don't rise, that add up to more than all, too many, or one too small: refused, and nothing is kept.
  const ladderBody = steps => ({ chain: 'base', kind: 'take_profit', token: BULL, share_pct: 10, steps });
  await assert.rejects(orders.prepare(account, ladderBody([{ take_pct: 200, part_pct: 50 }, { take_pct: 100, part_pct: 50 }])), /Step 2 must sell at a higher rise than step 1/);
  await assert.rejects(orders.prepare(account, ladderBody([{ take_pct: 100, part_pct: 60 }, { take_pct: 200, part_pct: 50 }])), /add up to 110%/);
  await assert.rejects(orders.prepare(account, ladderBody([1, 2, 3, 4].map(i => ({ take_pct: i * 50, part_pct: 20 })))), /2 or 3 steps/);
  await assert.rejects(orders.prepare(account, ladderBody([{ take_pct: 100, part_pct: 90 }, { take_pct: 200, part_pct: 10 }])), /Step 2: An order needs at least \$5/);
  const { rows: [{ n: leftover }] } = await db.query(`SELECT count(*)::int AS n FROM meme_orders WHERE ladder IS NOT NULL AND ladder <> $1`, [lad.ladder]);
  assert.equal(leftover, 0, 'a ladder that fails part-way keeps none of its steps');
});
