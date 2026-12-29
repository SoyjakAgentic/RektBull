/**
 * Virtuals' early warning (src/trade/virtualsControls.js, docs/BUDGET_ORDERS.md, "Virtuals' early warning"): a
 * Virtuals coin's own code lets Virtuals block an address from receiving it, make a hold a "liquidity pool" and tax
 * it at any rate. The trade service reads those from the coin before every budget buy of one and at every exit check:
 *   - the words for each, and what a read that fails does;
 *   - a tax above the usual 1% stops a coin at its checks; a hold or wallet Virtuals has reached stops that budget's buy;
 *   - a position whose coin or hold it has reached is sold, within the floor, and the user is told once (and not told
 *     to withdraw what can't be withdrawn); with nothing changed, the usual exit rules decide.
 * On the real database with the stand-in chain (test/helpers/budgetChain.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { DATABASE_URL: DB || '', JWT_SECRET: 'test-secret' });
const virtuals = require('../src/trade/virtualsControls');
const cache = require('../src/lib/cache');

const COIN = '0x' + 'a7'.repeat(20); // a graduated Virtuals coin
const VIRTUAL = '0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b';
const FOLLOWED = '0x' + 'cc'.repeat(20);

test('the words for each of Virtuals\' controls; nothing when all is as usual', async () => {
  const usual = { owner_blocked: false, hold_blocked: false, hold_is_pool: false, buy_tax_bps: 100, sell_tax_bps: 100 };
  assert.deepEqual(virtuals.warnings(usual), []);
  const all = virtuals.warnings({ owner_blocked: true, hold_blocked: true, hold_is_pool: true, buy_tax_bps: 2500, sell_tax_bps: 150 });
  assert.deepEqual(all.map(w => w.id), ['owner_blocked', 'hold_blocked', 'hold_is_pool_2500', 'buy_tax_2500', 'sell_tax_150'], 'each names the value seen');
  assert.notEqual(virtuals.warnings({ ...usual, buy_tax_bps: 300 })[0].id, virtuals.warnings({ ...usual, buy_tax_bps: 200 })[0].id, 'a tax that changes again is a new warning');
  assert.match(all[0].text, /blocked your wallet from receiving the coin, so it can't be withdrawn from your hold/);
  assert.match(all[2].text, /marked your hold a "liquidity pool", so every transfer of the coin out of it pays its buy tax \(25% now\)/);
  assert.match(all[3].text, /tax on buys is 25%, above Virtuals' usual 1%/);
  assert.match(all[4].text, /tax on sales is 1\.5%/);
  assert.equal(virtuals.describe(all.slice(3)), `${all[3].text}; ${all[4].text}`);

  // Read from the coin itself, for this user's wallet and hold; a read that fails throws (the callers decide).
  const asked = [];
  const read = async (chain, to, iface, fn, args = []) => { asked.push([chain, to, fn, ...args]); if (fn === 'isLiquidityPool' && args[0] === 'hold-down') throw new Error('timeout'); return fn === 'blacklists' ? args[0] === 'me' : fn === 'isLiquidityPool' ? false : 100; };
  require('../src/lib/cache')._memory.clear();
  const c = await virtuals.controls(read, COIN, { owner: 'me', hold: 'my-hold' });
  assert.deepEqual(c, { owner_blocked: true, hold_blocked: false, hold_is_pool: false, buy_tax_bps: 100, sell_tax_bps: 100 });
  assert.ok(asked.every(a => a[0] === 'base' && a[1] === COIN));
  assert.deepEqual(asked.filter(a => a[2] !== 'projectBuyTaxBasisPoints' && a[2] !== 'projectSellTaxBasisPoints').map(a => a.slice(2)), [['blacklists', 'me'], ['blacklists', 'my-hold'], ['isLiquidityPool', 'my-hold']]);
  await assert.rejects(virtuals.controls(read, COIN, { owner: 'me', hold: 'hold-down' }), /timeout/);

  // Kept 30 seconds, every value read together: never a tax cached earlier (by taxes()) carried into a new reading.
  // `fresh` reads them all now.
  cache._memory.clear();
  let tax = 100;
  const read2 = async (chain, to, iface, fn) => (fn === 'blacklists' || fn === 'isLiquidityPool' ? false : tax);
  assert.equal((await virtuals.taxes(read2, COIN)).buy_tax_bps, 100);
  tax = 700;
  assert.equal((await virtuals.controls(read2, COIN, { owner: 'me', hold: 'h' })).buy_tax_bps, 700, 'read with the rest, not taken from taxes()\'s cache');
  tax = 900;
  assert.equal((await virtuals.controls(read2, COIN, { owner: 'me', hold: 'h' })).buy_tax_bps, 700, 'kept for the exit checks\' passes');
  assert.equal((await virtuals.controls(read2, COIN, { owner: 'me', hold: 'h' }, { fresh: true })).buy_tax_bps, 900, 'fresh: read now');
});

test('the Trade desk\'s reading for a wallet that holds the coin itself, and the risks it adds', async () => {
  const asked = [];
  let blocked = false;
  const read = async (chain, to, iface, fn, args = []) => { asked.push([chain, to, fn, ...args]); return fn === 'blacklists' ? blocked : fn === 'isLiquidityPool' ? args[0] === 'smart-wallet' : fn === 'projectSellTaxBasisPoints' ? 2500 : 100; };
  assert.deepEqual(await virtuals.forWallet(read, COIN, 'me'), { wallet_blocked: false, wallet_is_pool: false, buy_tax_bps: 100, sell_tax_bps: 2500 });
  assert.deepEqual(asked.map(a => a.slice(2).join(' ')).sort(), ['blacklists me', 'isLiquidityPool me', 'projectBuyTaxBasisPoints', 'projectSellTaxBasisPoints'], 'read from the coin for that wallet, nothing cached');
  assert.ok(asked.every(([chain, to]) => chain === 'base' && to === COIN));
  assert.equal((await virtuals.forWallet(read, COIN, 'smart-wallet')).wallet_is_pool, true);
  blocked = true;
  assert.deepEqual(await virtuals.forWallet(read, COIN, 'smart-wallet'), { wallet_blocked: true }, 'blocked: that alone refuses the buy');
  await assert.rejects(virtuals.forWallet(async () => { throw new Error('timeout'); }, COIN, 'me'), /timeout/, 'a read that fails throws: the Trade desk asks the user to confirm without it');
  // A wallet read as blocked stays blocked when another read fails: the refusal isn't lost to a failed tax read.
  const taxDown = async (chain, to, iface, fn) => { if (fn.startsWith('project')) throw new Error('timeout'); return fn === 'blacklists'; };
  assert.deepEqual(await virtuals.forWallet(taxDown, COIN, 'me'), { wallet_blocked: true });
  const listDown = async (chain, to, iface, fn) => { if (fn === 'blacklists') throw new Error('timeout'); return fn === 'isLiquidityPool' ? false : 100; };
  await assert.rejects(virtuals.forWallet(listDown, COIN, 'me'), /timeout/, 'the blacklist unread: a read that failed');

  const usual = { wallet_blocked: false, wallet_is_pool: false, buy_tax_bps: 100, sell_tax_bps: 100 };
  assert.deepEqual(virtuals.walletRisks(usual), []);
  const all = virtuals.walletRisks({ ...usual, wallet_is_pool: true, buy_tax_bps: 300, sell_tax_bps: 2500 });
  assert.deepEqual(all.map(r => r.id), ['virtuals_wallet_is_pool_300_2500', 'virtuals_buy_tax_300', 'virtuals_sell_tax_2500'], 'each names the value seen, so a change is asked again');
  assert.ok(all.every(r => r.severity === 'high' && r.source === virtuals.SOURCE));
  assert.match(all[0].title, /marked your wallet a "liquidity pool", so moving the coin out of it pays its tax \(3% now\)/);
  // The risk asked on every Virtuals buy: what the code allows, its source, and not a claim that Virtuals has used it.
  assert.equal(virtuals.TRADE_RISK.id, 'virtuals_controls');
  assert.match(virtuals.TRADE_RISK.evidence, /addBlacklistAddress.*addLiquidityPool.*setProjectTaxRates/);
  assert.match(virtuals.TRADE_RISK_MESSAGE, /not a claim that Virtuals has done it/);
});

test('the budget page says what the watch does, and that it is RektBull\'s service, not the contract', () => {
  const text = require('../src/trade/memeBudgets').disclosure({ chain: 'base', kind: 'copy', symbol: 'VIRTUAL', total: 100, day: 50, buy: 10, maxLossPct: 50 }).launchpads;
  assert.match(text, /if Virtuals blocks your wallet or your hold, makes your hold a "liquidity pool", or raises the tax above its usual 1%, budgets stop buying that coin and sell what your hold has of it, never below your floor/);
  assert.match(text, /That watch is RektBull's service, not the contract, and it can't stop Virtuals acting faster than a sale lands/);
  assert.match(require('node:fs').readFileSync(require.resolve('../public/evm-budgets.js'), 'utf8'), /That watch is RektBull's service, not the contract/, 'the page, before anything is fetched');
});

test('budgets on Base: Virtuals\' controls stop the buys and sell what a hold has, within the floor', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const env = require('../src/config/env');
  const db = require('../src/config/db');
  const tx = require('../src/trade/memeBudgetTx');
  const budgets = require('../src/trade/memeBudgets');
  const { standIn, E18, CONTRACT } = require('./helpers/budgetChain');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const user = ethers.Wallet.createRandom();
  const exec = ethers.Wallet.createRandom();
  const owner = user.address.toLowerCase();
  const executor = exec.address.toLowerCase();
  const saved = { ...env };
  Object.assign(env, { memeBudgetsEnabled: true, memeBudgets: { base: CONTRACT.base }, memeBudgetsExecutor: executor, memePrivateSend: {} });
  const chain = standIn();
  budgets._setProvider(name => chain.provider({ bsc: 56, base: 8453 }[name]));
  let nonce = 0;
  budgets._setExecutor(async () => ({
    address: executor,
    signer: {
      populateTransaction: async c => ({ to: c.to, data: c.data, value: 0n, chainId: 8453, nonce: c.nonce ?? nonce++, gasLimit: 400_000n, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1_000_000n, type: 2 }),
      signTransaction: t2 => exec.signTransaction(t2),
    },
  }));
  const lp = require('../src/services/launchpads');
  const dd = require('../src/services/dueDiligence');
  const launches = require('../src/services/launches');
  const prices = require('../src/providers/prices');
  const orig = { identify: lp.identify, quick: dd.quickCheck, forTrade: launches.forTrade, usd: prices.usdPrice };
  t.after(async () => {
    Object.assign(lp, { identify: orig.identify }); dd.quickCheck = orig.quick; launches.forTrade = orig.forTrade; prices.usdPrice = orig.usd;
    budgets._setProvider(null); budgets._setExecutor(null); Object.assign(env, saved);
    await db.getPool().end();
  });
  lp.identify = async (c, token) => (c === 'base' && token === COIN ? { launchpad: 'virtuals', name: 'Virtuals', version: 5, state: 'graduated', source: 'Virtuals (stand-in)' } : { launchpad: null });
  dd.quickCheck = async () => ({ verdict: 'low', flags: [] });
  launches.forTrade = async () => ({ young: true, risk: 'ok', detail: 'no bundle found (stand-in)' });
  prices.usdPrice = async id => (id === 'coingecko:virtual-protocol' ? 1 : null);
  const fresh = async () => { cache._memory.clear(); await db.query('DELETE FROM cache'); };

  const { rows: [{ id: acct }] } = await db.query(`INSERT INTO accounts (wallet) VALUES ($1) RETURNING id`, [owner]);
  await db.query(`INSERT INTO followed_wallets (account_id, address, family, auto_copy) VALUES ($1, $2, 'evm', true)`, [acct, FOLLOWED]);
  await db.query(`INSERT INTO alert_channels (account_id, kind, target, verified_at) VALUES ($1, 'telegram', '123', now())`, [acct]);
  const until = new Date(Date.now() + 7 * 86400_000);
  const { rows: [b] } = await db.query(
    `INSERT INTO meme_budgets (account_id, chain, contract, budget_id, owner, executor, quote, quote_symbol, kind, per_trade, period_max, period_secs, max_buys, total_max, max_mcap, max_loss_bps, valid_until, state, confirmed_at)
     VALUES ($1, 'base', $2, 9, $3, $4, $5, 'VIRTUAL', 'copy', $6, $7, 86400, 5, $8, $9, 5000, $10, 'open', now()) RETURNING *`,
    [acct, CONTRACT.base, owner, executor, VIRTUAL, (50n * E18).toString(), (100n * E18).toString(), (200n * E18).toString(), (2n ** 128n - 1n).toString(), until]);
  chain.setBudget('base', 9n, { owner, validUntil: BigInt(Math.floor(until / 1000)), maxLossBps: 5000, maxBuys: 5, executor, periodSecs: 86400, quote: VIRTUAL, perTradeMax: 50n * E18, periodMax: 100n * E18, totalMax: 200n * E18, maxMcap: 2n ** 128n - 1n });
  chain.native.set(executor, E18);
  chain.hold(VIRTUAL, owner, 200n * E18);
  chain.approve(VIRTUAL, owner, CONTRACT.base, 200n * E18);
  chain.hold(COIN, '0x' + '0'.repeat(40), 0n);
  chain.buyRate.set(COIN, 1000n);
  const coin = chain.agent(COIN);
  const hold = chain.holdOf(owner);
  let signal = 0;
  const copy = async () => {
    const { rows: [sg] } = await db.query(`INSERT INTO meme_copy_signals (chain, wallet, token, tx_hash) VALUES ('base', $1, $2, $3) RETURNING id`, [FOLLOWED, COIN, '0x' + (++signal).toString(16).padStart(64, '0')]);
    return budgets.fireCopy(sg.id);
  };

  // ── Buys: the coin's taxes at its checks; the user's wallet and hold at each budget's buy ──
  coin.buyTax = 1000;
  await fresh();
  const taxed = await copy();
  assert.match(taxed.skipped, /^Virtuals has changed its controls on it: its tax on buys is 10%, above Virtuals' usual 1%\.$/);
  const { rows: [sg1] } = await db.query('SELECT checks FROM meme_copy_signals WHERE id = $1', [signal]);
  const vc = sg1.checks.find(c => c.check === 'virtuals_controls');
  assert.deepEqual([vc.ok, vc.source], [false, virtuals.SOURCE], 'the check names its source');
  coin.buyTax = 100;
  coin.down = true;
  await fresh();
  assert.match((await copy()).skipped, /^Virtuals' taxes on it couldn't be read \(/, 'a check that couldn\'t run fails');
  coin.down = false;
  for (const [what, set, unset, want] of [
    ['the user\'s wallet blocked', () => coin.blocked.add(owner), () => coin.blocked.delete(owner), /blocked your wallet from receiving the coin/],
    ['the hold blocked', () => coin.blocked.add(hold), () => coin.blocked.delete(hold), /blocked your hold from receiving the coin/],
    ['the hold made a pool', () => coin.pools.add(hold), () => coin.pools.delete(hold), /marked your hold a "liquidity pool"/],
  ]) {
    set();
    await fresh();
    const r = await copy();
    assert.equal(r.sent, 0, what);
    assert.match(r.results[0].skipped, want, what);
    unset();
  }
  assert.equal(chain.sent.length, 0, 'nothing bought while Virtuals\' controls reach it');
  // A clean reading in the cache doesn't let a buy through: each budget's buy reads its hold again then.
  await fresh();
  await budgets._virtualsWarnings('base', CONTRACT.base, owner, COIN); // cached: all as usual
  coin.blocked.add(hold);
  assert.match((await copy()).results[0].skipped, /blocked your hold/, 'read at the buy, not from the cache');
  coin.blocked.delete(hold);
  // Each read is counted against its RPC endpoint (usage.track).
  const usage = require('../src/providers/usage');
  const counted = () => [...usage._counts.entries()].filter(([k]) => k.startsWith('rpc')).reduce((n, [, v]) => n + v, 0);
  const before = counted();
  await fresh();
  await budgets._virtualsWarnings('base', CONTRACT.base, owner, COIN);
  assert.ok(counted() >= before + 5, 'the five control reads counted');
  await fresh();
  const bought = await copy();
  assert.equal(bought.sent, 1, `with all as usual, it's bought: ${JSON.stringify(bought)}`);
  assert.equal(tx.BUDGETS.parseTransaction({ data: chain.sent[0].tx.data }).name, 'buy');

  // ── Exits: the position as the contract has it, at about what it cost (no usual exit) ──
  await db.query(`DELETE FROM meme_budget_trades`);
  const delivered = 49_500n * E18;
  await db.query(`UPDATE meme_budget_positions SET cost = $2, amount = $3 WHERE token = $1`, [COIN, (50n * E18).toString(), delivered.toString()]);
  chain.setPosition('base', owner, COIN, { budgetId: 9n, executor, maxLossBps: 5000, quote: VIRTUAL, cost: 50n * E18, amount: delivered });
  chain.sellRate.set(COIN, 1000n);
  const due = () => db.query('UPDATE meme_budget_positions SET next_attempt_at = NULL');
  await fresh();
  assert.equal(await budgets.exits(budgets.config()), 0, 'nothing changed: the usual rules keep it');
  // A read that fails leaves the usual rules: nothing sold for it.
  coin.down = true;
  await fresh(); await due();
  assert.equal(await budgets.exits(budgets.config()), 0);
  coin.down = false;
  // Virtuals blocks the user's wallet: sold now, within the floor, and the user is told once (not to withdraw).
  coin.blocked.add(owner);
  await fresh(); await due();
  assert.equal(await budgets.exits(budgets.config()), 1);
  const sale = tx.BUDGETS.decodeFunctionData('sell', chain.sent.at(-1).tx.data);
  assert.deepEqual([sale[0].toLowerCase(), sale[1].toLowerCase(), sale[3]], [owner, COIN, delivered]);
  assert.ok(sale[4] >= tx.floorOf({ cost: 50n * E18, amount: delivered, maxLossBps: 5000 }, delivered), 'never under the floor');
  const { rows: [st] } = await db.query(`SELECT reason FROM meme_budget_trades WHERE side = 'sell'`);
  assert.equal(st.reason, 'virtuals_controls');
  const { rows: told } = await db.query(`SELECT title, detail FROM monitor_alerts WHERE account_id = $1 AND title LIKE '%Virtuals changed%'`, [acct]);
  assert.equal(told.length, 1);
  assert.match(told[0].title, /RektBull has sent a sale of it$/, 'told once it\'s sent, not before');
  assert.match(told[0].detail.reasons[0].text, /^Virtuals' token admin has blocked your wallet .*RektBull has sent a sale of it, never below your exit rule's floor/);
  assert.doesNotMatch(told[0].detail.reasons[0].text, /withdraw it to your wallet/);

  // The sale didn't land; the price has fallen under the floor, and the hold is a pool now too: nothing sent, the
  // user told (not to withdraw what can't be), once per change.
  await db.query(`UPDATE meme_budget_trades SET state = 'failed'`);
  chain.sellRate.set(COIN, 3000n);
  coin.pools.add(hold);
  const sentBefore = chain.sent.length;
  for (let i = 0; i < 2; i++) { await fresh(); await due(); await budgets.exits(budgets.config()); }
  assert.equal(chain.sent.length, sentBefore, 'nothing sent below the floor');
  const { rows: alerts } = await db.query(`SELECT title, detail FROM monitor_alerts WHERE account_id = $1 ORDER BY id`, [acct]);
  assert.equal(alerts.filter(a => /Virtuals changed/.test(a.title)).length, 2, 'told again for the new change, once');
  const floored = alerts.find(a => /exit rule/.test(a.title));
  assert.match(floored.title, /Virtuals changed its controls on it: it can't sell below your exit rule/);
  assert.match(floored.detail.reasons[0].text, /Nothing was sent; RektBull keeps trying while it can't\. Virtuals has blocked your wallet from receiving the coin, so it can't be withdrawn now\.$/);

  // The tax rises again while the sale is held: a new notice, for the new reading.
  coin.buyTax = 300;
  await fresh(); await due(); await budgets.exits(budgets.config());
  coin.buyTax = 400;
  await fresh(); await due(); await budgets.exits(budgets.config());
  const { rows: taxed2 } = await db.query(`SELECT detail FROM monitor_alerts WHERE account_id = $1 AND title LIKE '%Virtuals changed%' AND detail::text LIKE '%tax on buys%' ORDER BY id`, [acct]);
  assert.deepEqual(taxed2.map(a => a.detail.reasons[0].text.match(/tax on buys is (\d+)%/)[1]), ['3', '4'], 'each change of the tax told');
  // Back to an earlier reading: told again (3%, then 4%, then 3% is three changes); the same reading again isn't.
  coin.buyTax = 300;
  await fresh(); await due(); await budgets.exits(budgets.config());
  await fresh(); await due(); await budgets.exits(budgets.config());
  const { rows: taxed3 } = await db.query(`SELECT detail FROM monitor_alerts WHERE account_id = $1 AND title LIKE '%Virtuals changed%' AND detail::text LIKE '%tax on buys%' ORDER BY id`, [acct]);
  assert.deepEqual(taxed3.map(a => a.detail.reasons[0].text.match(/tax on buys is (\d+)%/)[1]), ['3', '4', '3'], 'a reading seen again after another told again, once (#251 review)');

  // The contract refuses the sale now: the user is told that, never that it's being sold.
  chain.sellRate.set(COIN, 1000n);
  const refuse = chain.refuseSell; chain.refuseSell = true;
  coin.blocked.delete(owner); coin.pools.delete(hold); coin.buyTax = 100; coin.blocked.add(hold);
  await fresh(); await due(); await budgets.exits(budgets.config());
  chain.refuseSell = refuse;
  const { rows: [refused] } = await db.query(`SELECT title, detail FROM monitor_alerts WHERE account_id = $1 AND title LIKE '%can''t sell it now%'`, [acct]);
  assert.ok(refused, 'told the sale is refused');
  assert.match(refused.detail.reasons[0].text, /the contract refuses the sale now .*Nothing was sent; it keeps trying\. You can also withdraw it to your wallet on the Launches page\.$/);

  // ── #251 review ──
  const alertsNow = async like => (await db.query(`SELECT id, title, detail FROM monitor_alerts WHERE account_id = $1 AND title LIKE $2 ORDER BY id`, [acct, like])).rows;
  const sells = () => chain.sent.filter(x => tx.BUDGETS.parseTransaction({ data: x.tx.data }).name === 'sell').length;
  coin.blocked.clear(); coin.pools.clear(); coin.buyTax = 100;
  await db.query(`UPDATE meme_budget_trades SET state = 'failed' WHERE state = 'sent'`);

  // A sale the chain refuses outright: the user is told it was refused, never that it was sent.
  coin.blocked.add(owner);
  chain.broadcastError = new Error('insufficient funds for gas * price + value');
  const refusedBefore = (await alertsNow("%can't sell it now%")).length;
  await fresh(); await due(); await budgets.exits(budgets.config());
  chain.broadcastError = null;
  const refusedNow = await alertsNow("%can't sell it now%");
  assert.equal(refusedNow.length, refusedBefore + 1, 'told it was refused');
  assert.match(refusedNow.at(-1).detail.reasons[0].text, /the sale was refused \(insufficient funds/);
  assert.equal((await alertsNow('%has sent a sale%')).length, 1, 'never "has sent a sale" for it (only the first, real one)');
  await db.query(`UPDATE meme_budget_trades SET state = 'failed' WHERE state = 'sent'`);

  // A sale already confirmed landed (confirmTrades() takes no sender lock) by the time its outcome is read: told as sent,
  // never as refused (#251 review).
  {
    const base = chain.provider(8453);
    budgets._setProvider(() => ({ ...base, broadcastTransaction: async raw => {
      const r = await base.broadcastTransaction(raw);
      await db.query(`UPDATE meme_budget_trades SET state = 'landed' WHERE state = 'sent' AND side = 'sell'`);
      return r;
    } }));
    const refusals = (await alertsNow("%can't sell it now%")).length;
    chain.sellRate.set(COIN, 1001n); // another price: not the refused sale's own transaction again
    try { await fresh(); await due(); await budgets.exits(budgets.config()); } finally { budgets._setProvider(name => chain.provider({ bsc: 56, base: 8453 }[name])); chain.sellRate.set(COIN, 1000n); }
    assert.equal((await alertsNow('%has sent a sale%')).length, 2, 'told it was sent');
    assert.equal((await alertsNow("%can't sell it now%")).length, refusals, 'not told it was refused');
    await db.query(`UPDATE meme_budget_trades SET state = 'failed' WHERE state IN ('sent', 'landed')`);
  }

  // The position changes between its reading and its sale (a buy since): nothing is sold on the old reading.
  const { rows: [pos] } = await db.query('SELECT * FROM meme_budget_positions WHERE token = $1', [COIN]);
  const base = chain.provider(8453);
  let reads = 0;
  budgets._setProvider(() => ({ ...base, call: async c => {
    const out = await base.call(c);
    if (tx.BUDGETS.parseTransaction({ data: c.data })?.name === 'positions' && ++reads === 1) {
      chain.setPosition('base', owner, COIN, { budgetId: 9n, executor, maxLossBps: 5000, quote: VIRTUAL, cost: 60n * E18, amount: delivered + 1000n * E18 });
    }
    return out;
  } }));
  const sellsBefore = sells();
  await fresh(); await due(); await budgets.exits(budgets.config());
  budgets._setProvider(name => chain.provider({ bsc: 56, base: 8453 }[name]));
  assert.equal(sells(), sellsBefore, 'not sold on what was read before the position changed');
  chain.setPosition('base', owner, COIN, { budgetId: 9n, executor, maxLossBps: 5000, quote: VIRTUAL, cost: 50n * E18, amount: delivered });
  coin.blocked.clear();

  // The cached reading saw the wallet blocked and the fresh one can't be read: the usual rules, and no advice to withdraw.
  chain.sellRate.set(COIN, 3000n);
  await db.query(`UPDATE meme_budget_positions SET sell_requested = 'the wallet you copy sold' WHERE id = $1`, [pos.id]);
  await fresh();
  coin.blocked.add(owner);
  await budgets._virtualsWarnings('base', CONTRACT.base, owner, COIN); // cached
  coin.down = true;
  // Queueing the notice fails this time: it's kept, and queued at the next pass.
  const dispatch = require('../src/alerts/dispatch');
  const enqueue = dispatch.enqueue;
  dispatch.enqueue = async () => { throw new Error('connection terminated'); };
  try { await due(); await budgets.exits(budgets.config()); } finally { dispatch.enqueue = enqueue; coin.down = false; }
  const held = (await alertsNow("%can't sell below your exit rule%")).filter(a => !/Virtuals changed/.test(a.title)).at(-1); // the usual rules' notice
  assert.ok(held, 'told it is held at the floor');
  assert.doesNotMatch(held.detail.reasons[0].text, /withdraw the coins to your wallet/, 'not told to withdraw what their wallet can\'t receive');
  assert.match(held.detail.reasons[0].text, /blocked your wallet from receiving the coin/);
  const deliveries = async id => Number((await db.query('SELECT count(*) AS n FROM alert_deliveries WHERE alert_id = $1', [id])).rows[0].n);
  assert.equal(await deliveries(held.id), 0, 'stored, not yet queued');
  await dispatch.requeueUnsent('meme_order');
  assert.equal(await deliveries(held.id), 1, 'queued again at the next pass');
  coin.blocked.clear();
  await db.query(`UPDATE meme_budget_positions SET sell_requested = NULL WHERE id = $1`, [pos.id]);
  chain.sellRate.set(COIN, 1000n);

  // A provider's daily allowance used up: positions are still read back (a landed buy is watched for its exit).
  const rpcKey = [...usage._counts.keys()].find(k => k.startsWith('rpc:'));
  const [rpcName, day] = rpcKey.split('|');
  const limits = env.providerDailyLimits;
  env.providerDailyLimits = { ...limits, [rpcName]: 10 };
  usage._counts.set(rpcKey, 1000);
  await db.query(`UPDATE meme_budget_positions SET amount = '0' WHERE id = $1`, [pos.id]);
  const stops = require('../src/admin/stops');
  await stops.set('auto_trading', true, { wallet: '0xadmin', reason: 'test' });
  try {
    await budgets.tick();
  } finally {
    env.providerDailyLimits = limits;
    usage._counts.delete(`${rpcName}|${day}`);
    await stops.set('auto_trading', false, { wallet: '0xadmin', reason: 'test' });
  }
  const { rows: [synced] } = await db.query('SELECT amount FROM meme_budget_positions WHERE id = $1', [pos.id]);
  assert.equal(synced.amount, delivered.toString(), 'read back from the contract under the limit');

  // Every notice was queued to the user's alert channels.
  const { rows: [{ n: unqueued }] } = await db.query(
    `SELECT count(*)::int AS n FROM monitor_alerts a WHERE a.account_id = $1 AND NOT EXISTS (SELECT 1 FROM alert_deliveries d WHERE d.alert_id = a.id)`, [acct]);
  assert.equal(unqueued, 0, 'no notice left without its delivery');
});

test('a coin known by its own code: AgentToken\'s controls, whoever made it', async () => {
  const node = () => Object.assign(new Error('execution reverted'), { fromNode: true, code: 3 });
  const agent = async (chain, to, iface, fn) => { assert.equal(chain, 'base'); return fn.startsWith('project') ? 100n : false; };
  assert.equal(await virtuals.isAgentToken(agent, '0x' + 'a1'.repeat(20)), true);
  const plain = async () => { throw node(); };
  assert.equal(await virtuals.isAgentToken(plain, '0x' + 'a2'.repeat(20)), false, 'a call the coin refuses: not an AgentToken');
  const fallback = async () => { throw Object.assign(new Error('could not decode result data'), { code: 'BAD_DATA' }); };
  // A node answers "0x" for an address with no code: then the code is read. None there: a no.
  assert.equal(await virtuals.isAgentToken(fallback, '0x' + 'a3'.repeat(20), async () => '0x'), false, 'no contract at the address: not an AgentToken');
  // Code that gave an answer that doesn't decode: a failed read, not a no, and not kept.
  const ODD = '0x' + 'a8'.repeat(20);
  await assert.rejects(virtuals.isAgentToken(fallback, ODD, async () => '0x6080'), /doesn't decode/);
  assert.equal(await virtuals.isAgentToken(agent, ODD), true, 'read again, not kept as "no"');
  const partly = async (chain, to, iface, fn) => { if (fn === 'blacklists') throw node(); return fn.startsWith('project') ? 100n : false; };
  assert.equal(await virtuals.isAgentToken(partly, '0x' + 'a4'.repeat(20)), false, 'all three, or not one');
  const COIN5 = '0x' + 'a5'.repeat(20);
  await assert.rejects(virtuals.isAgentToken(async () => { throw new Error('every endpoint failed'); }, COIN5), /every endpoint failed/);
  assert.equal(await virtuals.isAgentToken(agent, COIN5), true, 'a read that failed isn\'t kept as "no"');
  // A node's own error that isn't a revert (a rate limit) says nothing about the coin: a failed read, not a no.
  const COIN6 = '0x' + 'a6'.repeat(20);
  const limited = async () => { throw Object.assign(new Error('rate limit exceeded'), { fromNode: true, code: -32005 }); };
  await assert.rejects(virtuals.isAgentToken(limited, COIN6), /rate limit/);
  assert.equal(await virtuals.isAgentToken(agent, COIN6), true, 'a rate-limited read isn\'t kept as "no"');
  assert.equal(await virtuals.isAgentToken(async () => { throw Object.assign(new Error('execution reverted'), { fromNode: true, code: -32000 }); }, '0x' + 'a7'.repeat(20)), false, 'a revert by message: a no');
});
