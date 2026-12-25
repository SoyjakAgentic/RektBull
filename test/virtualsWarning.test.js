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

const COIN = '0x' + 'a7'.repeat(20); // a graduated Virtuals coin
const VIRTUAL = '0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b';
const FOLLOWED = '0x' + 'cc'.repeat(20);

test('the words for each of Virtuals\' controls; nothing when all is as usual', async () => {
  const usual = { owner_blocked: false, hold_blocked: false, hold_is_pool: false, buy_tax_bps: 100, sell_tax_bps: 100 };
  assert.deepEqual(virtuals.warnings(usual), []);
  const all = virtuals.warnings({ owner_blocked: true, hold_blocked: true, hold_is_pool: true, buy_tax_bps: 2500, sell_tax_bps: 150 });
  assert.deepEqual(all.map(w => w.id), ['owner_blocked', 'hold_blocked', 'hold_is_pool', 'buy_tax', 'sell_tax']);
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
  const cache = require('../src/lib/cache');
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
  assert.match(told[0].detail.reasons[0].text, /^Virtuals' token admin has blocked your wallet .*RektBull is selling it now, while a sale still works and never below your exit rule's floor: a sale pays you in VIRTUAL, which the coin doesn't control\.$/);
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
  assert.match(floored.detail.reasons[0].text, /\(Virtuals has blocked your wallet from receiving the coin, so it can't be withdrawn now\)\.$/);
});
