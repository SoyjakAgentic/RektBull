/**
 * Budgets on BNB Chain and Base (src/trade/memeBudgets.js), on the real database with a stand-in chain
 * (test/helpers/budgetChain.js: an RPC answering as the Meme Budgets contract, the tokens and a v2 pool):
 *   - off until set up;
 *   - a copy budget prepared (Solana's defaults in dollars, the wrap, the approval and openBudget, simulated first),
 *     opened from its receipt (BudgetOpened), refused when the receipt says otherwise;
 *   - a followed wallet's buy: a signal, the checks, then bought with the budget (priced by simulating the buy), the
 *     buy recorded and sent, confirmed from BudgetBought, the position read back from the contract;
 *   - a late signal, a coin the checks stop, the emergency stop: nothing bought;
 *   - exits: the take-profit sells (priced by a sale simulated with an impossible minimum), never under the floor;
 *     below the floor nothing is sent and the user is told; the copied wallet selling sells;
 *   - the graduation sniper: a coin close to graduating checked, then bought in its v2 pool at graduation, after the
 *     liquidity and insider checks;
 *   - cancelling and withdrawing: the user's calls; a cancelled budget read back from the contract.
 * The calls themselves run against the contract in contracts/test/memeBudgetsService.test.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { DATABASE_URL: DB || '', JWT_SECRET: 'test-secret' });
const env = require('../src/config/env');
const tx = require('../src/trade/memeBudgetTx');
const budgets = require('../src/trade/memeBudgets');
const { standIn, E18, CONTRACT } = require('./helpers/budgetChain');

const WBNB = '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c';
const FOUR = '0x' + 'f4'.repeat(20); // a four.meme coin on its curve
const GRAD = '0x' + 'f6'.repeat(20); // a four.meme coin about to graduate
const FOLLOWED = '0x' + 'cc'.repeat(20);

test('off until set up: a plain reason, and nothing runs', async () => {
  const saved = { ...env };
  try {
    Object.assign(env, { memeBudgetsEnabled: false });
    assert.match(budgets.config().off, /once RektBull's Meme Budgets contract has been audited and deployed/);
    await assert.rejects(budgets.prepare({ id: 1, wallet: '0x' + 'ab'.repeat(20) }, { chain: 'bsc' }), e => e.status === 503);
    assert.deepEqual(await budgets.tick(), { skipped: budgets.config().off });
    Object.assign(env, { memeBudgetsEnabled: true, memeBudgets: {}, memeBudgetsExecutor: '' });
    assert.match(budgets.config().off, /MEME_BUDGETS/);
    Object.assign(env, { memeBudgets: { bsc: CONTRACT.bsc, solana: 'x' } });
    assert.match(budgets.config().off, /MEME_BUDGETS_EXECUTOR/);
    Object.assign(env, { memeBudgetsExecutor: '0x' + 'e'.repeat(40) });
    assert.deepEqual(budgets.config().contracts, { bsc: CONTRACT.bsc }, 'only BNB Chain and Base, only addresses');
    assert.equal(await budgets.onFollowedBuy('ethereum', FOLLOWED, FOUR, '0x01'), null);
  } finally { Object.assign(env, saved); }
});

test('budgets on BNB Chain and Base, end to end: opened, copy buys, exits by the rule, the sniper at graduation, cancelling', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const cache = require('../src/lib/cache');
  const user = ethers.Wallet.createRandom();
  const exec = ethers.Wallet.createRandom();
  const owner = user.address.toLowerCase();
  const executor = exec.address.toLowerCase();
  const saved = { ...env };
  Object.assign(env, { memeBudgetsEnabled: true, memeBudgets: { bsc: CONTRACT.bsc, base: CONTRACT.base }, memeBudgetsExecutor: executor, memePrivateSend: {} });
  const chain = standIn();
  budgets._setProvider(name => chain.provider({ bsc: 56, base: 8453 }[name]));
  let nonce = 0;
  let slowPopulate = 0; // ms the executor's transaction takes to prepare (a slow node)
  budgets._setExecutor(async name => ({
    address: executor,
    signer: {
      populateTransaction: async c => (slowPopulate && await new Promise(r => setTimeout(r, slowPopulate)), { to: c.to, data: c.data, value: 0n, chainId: { bsc: 56, base: 8453 }[name], nonce: c.nonce ?? nonce++, gasLimit: 400_000n, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1_000_000n, type: 2 }),
      signTransaction: t2 => exec.signTransaction(t2),
    },
  }));
  chain.native.set(executor, E18);
  chain.native.set(owner, 2n * E18);
  chain.hold(FOUR, '0x' + '0'.repeat(40), 0n); // known tokens
  chain.hold(GRAD, '0x' + '0'.repeat(40), 0n);
  chain.hold(WBNB, owner, 0n);

  const lp = require('../src/services/launchpads');
  const dd = require('../src/services/dueDiligence');
  const launches = require('../src/services/launches');
  const prices = require('../src/providers/prices');
  const live = require('../src/services/liveLaunches');
  const orig = { identify: lp.identify, quick: dd.quickCheck, forTrade: launches.forTrade, usd: prices.usdPrice, live: live.live };
  t.after(async () => {
    lp.identify = orig.identify; dd.quickCheck = orig.quick; launches.forTrade = orig.forTrade; prices.usdPrice = orig.usd; live.live = orig.live;
    budgets._setProvider(null); budgets._setExecutor(null); Object.assign(env, saved);
    await db.getPool().end();
  });
  prices.usdPrice = async id => ({ 'coingecko:solana': 150, 'coingecko:binancecoin': 600, 'coingecko:ethereum': 3000, 'coingecko:virtual-protocol': 1 })[id] ?? null;
  const pads = new Map([[FOUR, 'curve'], [GRAD, 'curve']]);
  lp.identify = async (c, token) => (c === 'bsc' && pads.has(token) ? { launchpad: 'fourmeme', name: 'four.meme', quote: 'bnb', state: pads.get(token), source: 'four.meme (stand-in)' } : { launchpad: null });
  let risk = { verdict: 'low', flags: [] };
  dd.quickCheck = async () => risk;
  launches.forTrade = async () => ({ young: true, risk: 'ok', detail: 'no bundle found (stand-in)' });

  const { rows: [{ id: acct }] } = await db.query(`INSERT INTO accounts (wallet) VALUES ($1) RETURNING id`, [owner]);
  const account = { id: acct, wallet: owner };

  // ── 1. A copy budget: Solana's defaults in dollars, the calls the wallet sends, simulated first ──
  const d = await budgets.defaults('bsc', null, 'copy');
  assert.equal(d.quote_symbol, 'WBNB');
  assert.equal(d.buy, 0.025, '0.1 SOL at $150 is $15: 0.025 BNB at $600');
  assert.equal(d.total, 0.25);
  await assert.rejects(budgets.prepare(account, { chain: 'bsc', kind: 'copy' }), /Enter a market-cap ceiling \(in WBNB\)/);
  await assert.rejects(budgets.prepare(account, { chain: 'base', kind: 'snipe', quote_symbol: 'WETH', ceiling: 100 }), /in VIRTUAL/);
  const prep = await budgets.prepare(account, { chain: 'bsc', kind: 'copy', ceiling: 500 });
  assert.equal(prep.calls.chain_id, '0x38');
  assert.deepEqual(prep.calls.calls.map(c => c.label), ['Wrap into WBNB', 'Approve the budget for WBNB', 'Open the budget']);
  assert.equal(BigInt(prep.calls.calls[0].value), 25n * E18 / 100n, 'wraps the total: the wallet holds no WBNB');
  const approve = tx.ERC20.decodeFunctionData('approve', prep.calls.calls[1].data);
  assert.equal(approve[0].toLowerCase(), CONTRACT.bsc);
  assert.equal(approve[1], 25n * E18 / 100n);
  const [p] = tx.BUDGETS.decodeFunctionData('openBudget', prep.calls.calls[2].data);
  assert.equal(p.executor.toLowerCase(), executor);
  assert.equal(p.quote.toLowerCase(), WBNB);
  assert.equal(p.perTradeMax, 25n * E18 / 1000n);
  assert.equal(p.maxMcap, 500n * E18);
  assert.equal(Number(p.maxLossBps), 5000);
  assert.match(prep.disclosure.worst_case, /0\.25 WBNB \(about \$150\) in all/);
  assert.match(prep.disclosure.launchpads, /four\.meme controls how it can be transferred/);
  assert.match(prep.disclosure.checks_rule, /RektBull's service, not the contract/);

  // Opened onchain: the receipt's BudgetOpened, checked against what was prepared.
  const bid = prep.budget.id;
  const openHash = '0x' + '01'.repeat(32);
  assert.deepEqual(await budgets.confirm(account, bid, { tx_hash: openHash }), { waiting: true, message: 'Not on the chain yet: try again in a few seconds.' });
  const opened = { owner: user.address, validUntil: BigInt(p.validUntil), maxLossBps: 5000, maxBuys: Number(p.maxBuys), executor: exec.address, periodSecs: 86400, quote: WBNB, perTradeMax: p.perTradeMax, periodMax: p.periodMax, totalMax: p.totalMax, maxMcap: p.maxMcap };
  const evOpen = (o, id = 7n) => ['BudgetOpened', [id, o.owner, o.executor, o.quote, o.perTradeMax, o.periodMax, 86400n, BigInt(o.maxBuys), o.totalMax, o.maxMcap, o.validUntil, BigInt(o.maxLossBps)]];
  chain.land('bsc', openHash, [evOpen({ ...opened, totalMax: 1n })]);
  await assert.rejects(budgets.confirm(account, bid, { tx_hash: openHash }), /isn't the one prepared/);
  chain.land('bsc', openHash, [evOpen(opened)]);
  const conf = await budgets.confirm(account, bid, { tx_hash: openHash });
  assert.equal(conf.state, 'open');
  assert.equal(conf.budget.budget_id, '7');
  chain.setBudget('bsc', 7n, opened);
  chain.hold(WBNB, owner, 25n * E18 / 100n);
  chain.approve(WBNB, owner, CONTRACT.bsc, 25n * E18 / 100n);
  await assert.rejects(budgets.prepare(account, { chain: 'bsc', kind: 'copy', ceiling: 500 }), /already have a copy budget in WBNB/);

  // ── 2. A followed wallet's buy, copied: checked, priced by the contract, sent ──
  await db.query(`INSERT INTO followed_wallets (account_id, address, family, auto_copy) VALUES ($1, $2, 'evm', true)`, [acct, FOLLOWED]);
  chain.buyRate.set(FOUR, 10_000_000n); // 10 million coin units per wei: a 100 BNB market cap, under the 500 BNB ceiling
  // Past its deadline (notAfter: its block's time plus the tracker's two minutes) when the row would be written: no signal.
  assert.equal(await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'a9'.repeat(32), { notAfter: Date.now() / 1000 - 1 }), null, 'past its deadline');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM meme_copy_signals WHERE tx_hash = $1`, ['0x' + 'a9'.repeat(32)])).rows[0].n, 0);
  const sig = await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'aa'.repeat(32), { notAfter: Date.now() / 1000 + 60 });
  assert.ok(sig);
  assert.equal(await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'aa'.repeat(32)), null, 'each buy once');
  const fired = await budgets.fireCopy(sig);
  assert.equal(fired.sent, 1, JSON.stringify(fired));
  const buyTx = chain.sent.at(-1);
  const [bId, bToken, bVenue, bAmount, bMin] = tx.BUDGETS.decodeFunctionData('buy', buyTx.tx.data);
  assert.equal(bId, 7n);
  assert.equal(bToken.toLowerCase(), FOUR);
  assert.equal(Number(bVenue), tx.VENUE.fourmeme_curve);
  assert.equal(bAmount, 25n * E18 / 1000n, 'the whole per-trade amount: the room, the balance and the approval allow it');
  const delivered = (bAmount - bAmount / 100n) * 10_000_000n;
  assert.equal(bMin, delivered * 8500n / 10000n, 'the contract\'s own price, less the slippage');
  assert.equal(buyTx.tx.to.toLowerCase(), CONTRACT.bsc);
  const { rows: [sigRow] } = await db.query('SELECT signer, purpose FROM key_signatures ORDER BY id DESC LIMIT 1');
  assert.equal(sigRow.signer, executor, 'logged before signing');
  const { rows: [trade] } = await db.query('SELECT * FROM meme_budget_trades');
  assert.equal(trade.tx_hash, ethers.keccak256(buyTx.raw));
  assert.equal(trade.state, 'sent');

  // Landed: BudgetBought, and the position read back from the contract.
  chain.setPosition('bsc', owner, FOUR, { budgetId: 7n, executor: exec.address, maxLossBps: 5000, quote: WBNB, cost: bAmount, amount: delivered });
  chain.land('bsc', trade.tx_hash, [['BudgetBought', [7n, user.address, FOUR, tx.VENUE.fourmeme_curve, bAmount, bAmount, bAmount / 100n, delivered, 10n ** 27n]]]);
  await budgets.confirmTrades();
  const { rows: [pos] } = await db.query('SELECT * FROM meme_budget_positions WHERE token = $1', [FOUR]);
  assert.equal(pos.state, 'open');
  assert.equal(BigInt(pos.amount), delivered);
  assert.equal(BigInt(pos.cost), bAmount);
  assert.equal(pos.copy_wallet, FOLLOWED);
  const { rows: [landed] } = await db.query('SELECT state, result FROM meme_budget_trades WHERE id = $1', [trade.id]);
  assert.equal(landed.state, 'landed');
  assert.equal(landed.result.delivered, delivered.toString());
  const { rows: [pts] } = await db.query(`SELECT source, points FROM reward_points WHERE ref = $1`, [trade.tx_hash]);
  assert.equal(pts?.source, 'budget_trade', 'RektBull Points: a rebate of the fee the buy paid');

  // ── 3. Nothing bought: a late signal, a coin the checks stop, the emergency stop ──
  const late = await db.query(`INSERT INTO meme_copy_signals (chain, wallet, token, tx_hash, created_at) VALUES ('bsc', $1, $2, $3, now() - interval '10 minutes') RETURNING id`, [FOLLOWED, GRAD, '0x' + 'ab'.repeat(32)]);
  assert.match((await budgets.fireCopy(late.rows[0].id)).skipped, /a late copy isn't a copy/);
  risk = { verdict: 'critical', flags: [{ severity: 'critical', title: 'can\'t be sold (honeypot)' }] };
  const bad = await budgets.onFollowedBuy('bsc', FOLLOWED, GRAD, '0x' + 'ac'.repeat(32));
  assert.match((await budgets.fireCopy(bad)).skipped, /The token check found a critical risk: can't be sold/);
  risk = { verdict: 'low', flags: [] };
  const stops = require('../src/admin/stops');
  await stops.set('auto_trading', true, { wallet: '0x' + 'ad'.repeat(20), reason: 'test' });
  const s3 = await budgets.onFollowedBuy('bsc', FOLLOWED, GRAD, '0x' + 'ad'.repeat(32));
  assert.match((await budgets.fireCopy(s3)).skipped, /emergency stop/);
  await stops.set('auto_trading', false, { wallet: '0x' + 'ad'.repeat(20), reason: 'test over' });
  // A signal fired past its buy's deadline (not_after), when it's taken or once the checks are done: nothing bought.
  const sentBeforeLate = chain.sent.length;
  const pastDue = await db.query(`INSERT INTO meme_copy_signals (chain, wallet, token, tx_hash, not_after) VALUES ('bsc', $1, $2, $3, now() - interval '1 second') RETURNING id`, [FOLLOWED, FOUR, '0x' + 'b1'.repeat(32)]);
  assert.match((await budgets.fireCopy(pastDue.rows[0].id)).skipped, /The copied buy was over 2 minutes old/, 'past its deadline when taken');
  const adminServices = require('../src/admin/services');
  const realPaused = adminServices.isPaused;
  adminServices.isPaused = async (...a) => { await new Promise(r => setTimeout(r, 1200)); return realPaused.apply(adminServices, a); };
  try {
    const slow = await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'b2'.repeat(32), { notAfter: Date.now() / 1000 + 0.8 });
    assert.ok(slow, 'in time when written');
    assert.match((await budgets.fireCopy(slow)).skipped, /The copied buy was over 2 minutes old/, 'its deadline passed while it was checked');
  } finally { adminServices.isPaused = realPaused; }
  // And when it passes while a buy is prepared (a slow simulation): that buy isn't recorded or signed, nor any after it.
  const plainProvider = name => chain.provider({ bsc: 56, base: 8453 }[name]);
  budgets._setProvider(name => {
    const p = plainProvider(name), slow = Object.create(p);
    slow.call = async (t, ...r) => { if (String(t.from || '').toLowerCase() === executor) await new Promise(res => setTimeout(res, 1200)); return p.call(t, ...r); };
    return slow;
  });
  try {
    const prep = await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'b3'.repeat(32), { notAfter: Date.now() / 1000 + 0.8 });
    const r = await budgets.fireCopy(prep);
    assert.match(r.results?.[0]?.skipped || '', /The copied buy was over 2 minutes old/, `its deadline passed while the buy was prepared: ${JSON.stringify(r)}`);
  } finally { budgets._setProvider(plainProvider); }
  // And when it passes while the transaction is prepared (a slow node), once signed: neither recorded nor sent.
  slowPopulate = 1200;
  try {
    const tradesBefore = (await db.query('SELECT count(*)::int AS n FROM meme_budget_trades')).rows[0].n, sentBefore2 = chain.sent.length;
    const signedLate = await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'b4'.repeat(32), { notAfter: Date.now() / 1000 + 0.8 });
    const r = await budgets.fireCopy(signedLate);
    assert.match(r.results?.[0]?.skipped || '', /The copied buy was over 2 minutes old/, `its deadline passed while the transaction was prepared: ${JSON.stringify(r)}`);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM meme_budget_trades')).rows[0].n, tradesBefore, 'not recorded');
    assert.equal(chain.sent.length, sentBefore2, 'not sent');
  } finally { slowPopulate = 0; }
  assert.equal(chain.sent.length, sentBeforeLate, 'nothing sent');
  // And when it passes while the buy and its position are being recorded: the record is rolled back, nothing is sent,
  // and the open position is left as it was.
  const tx0 = db.tx, q0 = db.query;
  const slowRecord = async (sql, go) => { if (/INSERT INTO meme_budget_trades/.test(typeof sql === 'string' ? sql : sql?.text)) await new Promise(r => setTimeout(r, 1200)); return go(); };
  db.query = (sql, params) => slowRecord(sql, () => q0.call(db, sql, params));
  db.tx = fn => tx0.call(db, async c => { c.query = (sql, ...rest) => slowRecord(sql, () => Object.getPrototypeOf(c).query.call(c, sql, ...rest)); try { return await fn(c); } finally { delete c.query; } });
  try {
    const posBefore = (await q0.call(db, 'SELECT * FROM meme_budget_positions WHERE id = $1', [pos.id])).rows[0];
    const tradesBefore = (await q0.call(db, 'SELECT count(*)::int AS n FROM meme_budget_trades')).rows[0].n;
    const recordedLate = await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'b5'.repeat(32), { notAfter: Date.now() / 1000 + 0.8 });
    const r = await budgets.fireCopy(recordedLate);
    assert.match(r.results?.[0]?.skipped || '', /The copied buy was over 2 minutes old/, `its deadline passed while it was recorded: ${JSON.stringify(r)}`);
    assert.equal((await q0.call(db, 'SELECT count(*)::int AS n FROM meme_budget_trades')).rows[0].n, tradesBefore, 'not recorded');
    assert.deepEqual((await q0.call(db, 'SELECT * FROM meme_budget_positions WHERE id = $1', [pos.id])).rows[0], posBefore, 'the position as it was');
  } finally { db.tx = tx0; db.query = q0; }
  assert.equal(chain.sent.length, sentBeforeLate, 'nothing sent');

  // The wallet it copies sells while a copy of its earlier buy is prepared: the sale reaches the position, and the
  // buy's own write of it doesn't clear it.
  const tradeRow = (txh, side, block) => db.query(`INSERT INTO wallet_trades (chain, wallet, tx_hash, block, side, token) VALUES ('bsc', $1, $2, $3, $4, $5)`, [FOLLOWED, txh, block, side, FOUR]);
  await tradeRow('0x' + 'c1'.repeat(32), 'buy', 900);
  slowPopulate = 1200;
  let soldMidway;
  try {
    const sig = await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'c1'.repeat(32));
    const firing = budgets.fireCopy(sig);
    await new Promise(r => setTimeout(r, 600)); // the buy's transaction is being prepared
    await tradeRow('0x' + 'c2'.repeat(32), 'sell', 901);
    soldMidway = await budgets.copySellSignal('bsc', FOLLOWED, FOUR);
    const r = await firing;
    assert.equal(r.sent, 1, JSON.stringify(r));
  } finally { slowPopulate = 0; }
  assert.equal(soldMidway, 1, 'the sale reached the open position');
  const { rows: [kept] } = await db.query('SELECT sell_requested FROM meme_budget_positions WHERE id = $1', [pos.id]);
  assert.match(kept.sell_requested || '', /sold/, 'and the buy\'s write of the position kept it');
  // A buy the wallet has sold since (recorded after it) isn't copied at all.
  await db.query(`UPDATE meme_budget_positions SET sell_requested = NULL WHERE id = $1`, [pos.id]);
  const soldFirst = await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'c1'.repeat(31) + 'c3');
  await tradeRow('0x' + 'c1'.repeat(31) + 'c3', 'buy', 902);
  await tradeRow('0x' + 'c4'.repeat(32), 'sell', 903);
  const sentBeforeSold = chain.sent.length;
  assert.match((await budgets.fireCopy(soldFirst)).skipped, /has sold the coin since/);
  assert.equal(chain.sent.length, sentBeforeSold, 'nothing sent');
  // By block, not by when each was recorded: a sale in the buy's own block, recorded before it, still counts (two trades
  // in one block can't be ordered)...
  const sameBlock = await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'c5'.repeat(32));
  await tradeRow('0x' + 'c6'.repeat(32), 'sell', 910);
  await tradeRow('0x' + 'c5'.repeat(32), 'buy', 910);
  assert.match((await budgets.fireCopy(sameBlock)).skipped || '', /has sold the coin since/, 'a sale in the same block counts');
  assert.equal(chain.sent.length, sentBeforeSold, 'nothing sent');
  // ...and one from an earlier block, recorded after the buy (its receipt read late), doesn't stop the copy.
  const laterBuy = await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'c7'.repeat(32));
  await tradeRow('0x' + 'c7'.repeat(32), 'buy', 920);
  await tradeRow('0x' + 'c8'.repeat(32), 'sell', 919);
  const copied = await budgets.fireCopy(laterBuy);
  assert.equal(copied.sent, 1, `an earlier sale recorded late: copied (${JSON.stringify(copied)})`);
  assert.equal((await db.query('SELECT sell_requested FROM meme_budget_positions WHERE id = $1', [pos.id])).rows[0].sell_requested, null, 'and no sale requested');
  // A sale recorded while the buy and its position are committed: the sale's own signal finds no open position yet (this
  // one is reopened by that commit), and the position's write didn't see the sale; it's requested just after the commit.
  const held = (await db.query('SELECT cost, amount, opened_at FROM meme_budget_positions WHERE id = $1', [pos.id])).rows[0];
  await db.query(`UPDATE meme_budget_positions SET state = 'closed' WHERE id = $1`, [pos.id]);
  const duringCommit = await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'c9'.repeat(32));
  await tradeRow('0x' + 'c9'.repeat(32), 'buy', 930);
  const txBefore = db.tx;
  let signalled = null;
  db.tx = fn => txBefore.call(db, async c => {
    const r = await fn(c);
    if (signalled === null) { await tradeRow('0x' + 'ca'.repeat(32), 'sell', 931); signalled = await budgets.copySellSignal('bsc', FOLLOWED, FOUR); }
    return r;
  });
  let duringR;
  try { duringR = await budgets.fireCopy(duringCommit); } finally { db.tx = txBefore; }
  assert.equal(duringR.sent, 1, JSON.stringify(duringR));
  assert.equal(signalled, 0, 'the sale\'s signal found no open position');
  const after = (await db.query('SELECT state, sell_requested, next_attempt_at FROM meme_budget_positions WHERE id = $1', [pos.id])).rows[0];
  assert.equal(after.state, 'open');
  assert.match(after.sell_requested || '', /sold/, 'the sale is requested once the buy is recorded');
  assert.equal(after.next_attempt_at, null, 'to be tried now');
  // (The position as it was, for what follows.)
  await db.query(`UPDATE meme_budget_positions SET sell_requested = NULL, cost = $2, amount = $3, opened_at = $4 WHERE id = $1`, [pos.id, held.cost, held.amount, held.opened_at]);
  // (The buy sent above, never landed here, out of the way of the exits below.)
  await db.query(`DELETE FROM meme_budget_trades WHERE state = 'sent' AND side = 'buy' AND tx_hash <> $1`, [trade.tx_hash]);
  cache._memory.clear(); await db.query('DELETE FROM cache');
  const sentBefore = chain.sent.length;

  // ── 4. Exits: priced by a sale simulated with an impossible minimum ──
  // At the bought price (the same both ways), the value is about 98% of the cost: no exit yet.
  chain.sellRate.set(FOUR, 10_000_000n);
  await budgets.exits(budgets.config());
  assert.equal(chain.sent.length, sentBefore, 'no exit at 98% of the cost');
  const { rows: [valued] } = await db.query('SELECT last_value FROM meme_budget_positions WHERE id = $1', [pos.id]);
  const amount = delivered - delivered % 10n ** 9n;
  const gross0 = amount / 10_000_000n;
  assert.equal(BigInt(valued.last_value), gross0 - gross0 / 100n);
  // The price falls to under half: the stop-loss would sell, but the 50% rule's floor stops it; the user is told.
  chain.sellRate.set(FOUR, 40_000_000n);
  await db.query('UPDATE meme_budget_positions SET next_attempt_at = NULL');
  await budgets.exits(budgets.config());
  assert.equal(chain.sent.length, sentBefore, 'nothing sent below the floor');
  const { rows: [floored] } = await db.query('SELECT last_error FROM meme_budget_positions WHERE id = $1', [pos.id]);
  assert.match(floored.last_error, /below the exit rule's floor/);
  const { rows: alerts } = await db.query(`SELECT title, detail FROM monitor_alerts WHERE account_id = $1 AND title LIKE '%exit rule%'`, [acct]);
  assert.equal(alerts.length, 1, 'the user is told, once');
  assert.match(alerts[0].detail.reasons[0].text, /under your budget's floor/);
  // Past its selling time (30 days after its budget: the contract refuses any sale), nothing is tried, and why is said.
  const pastSell = { budgetId: 7n, executor: exec.address, maxLossBps: 5000, quote: WBNB, cost: bAmount, amount: delivered };
  chain.setPosition('bsc', owner, FOUR, { ...pastSell, sellUntil: BigInt(Math.floor(Date.now() / 1000) - 60) });
  chain.sellRate.set(FOUR, 4_500_000n);
  await db.query('UPDATE meme_budget_positions SET next_attempt_at = NULL');
  assert.equal(await budgets.exits(budgets.config()), 0);
  assert.equal(chain.sent.length, sentBefore, 'nothing sent past its selling time');
  const { rows: [ended] } = await db.query('SELECT last_error FROM meme_budget_positions WHERE id = $1', [pos.id]);
  assert.match(ended.last_error, /selling time has ended/);
  chain.setPosition('bsc', owner, FOUR, pastSell);
  // The price doubles: the take-profit (2×) sells all of it, never under the floor.
  chain.sellRate.set(FOUR, 4_500_000n);
  await db.query('UPDATE meme_budget_positions SET next_attempt_at = NULL');
  assert.equal(await budgets.exits(budgets.config()), 1);
  const sellTx = chain.sent.at(-1);
  const [sOwner, sToken, sVenue, sAmount, sMin] = tx.BUDGETS.decodeFunctionData('sell', sellTx.tx.data);
  assert.equal(sOwner.toLowerCase(), owner);
  assert.equal(sToken.toLowerCase(), FOUR);
  assert.equal(Number(sVenue), tx.VENUE.fourmeme_curve);
  assert.equal(sAmount, amount, 'four.meme sells whole multiples of 10^9 units');
  const value = amount / 4_500_000n - (amount / 4_500_000n) / 100n;
  assert.equal(sMin, value * 8500n / 10000n);
  assert.ok(sMin >= tx.floorOf({ cost: bAmount, amount: delivered, maxLossBps: 5000 }, amount));
  const { rows: [sale] } = await db.query(`SELECT * FROM meme_budget_trades WHERE side = 'sell'`);
  assert.equal(sale.reason, 'take_profit');
  chain.setPosition('bsc', owner, FOUR, null);
  chain.land('bsc', sale.tx_hash, [['BudgetSold', [user.address, FOUR, tx.VENUE.fourmeme_curve, amount, value, value / 99n, bAmount, 0n]]]);
  await budgets.confirmTrades();
  const { rows: [closed] } = await db.query('SELECT state, exit_reason FROM meme_budget_positions WHERE id = $1', [pos.id]);
  assert.deepEqual([closed.state, closed.exit_reason], ['closed', 'take_profit']);

  // The copied wallet selling sells a copy's position.
  await db.query(`UPDATE meme_budget_positions SET state = 'open', amount = $2, cost = $3, exit_reason = NULL, closed_at = NULL WHERE id = $1`, [pos.id, delivered.toString(), bAmount.toString()]);
  chain.setPosition('bsc', owner, FOUR, { budgetId: 7n, executor: exec.address, maxLossBps: 5000, quote: WBNB, cost: bAmount, amount: delivered });
  chain.sellRate.set(FOUR, 10_000_000n);
  assert.equal(await budgets.copySellSignal('bsc', FOLLOWED, FOUR), 1);
  assert.equal(await budgets.exits(budgets.config()), 1);
  const { rows: [copySale] } = await db.query(`SELECT reason FROM meme_budget_trades WHERE side = 'sell' ORDER BY id DESC LIMIT 1`);
  assert.equal(copySale.reason, 'copy_sell');

  // ── 5. The graduation sniper: checked near graduation, bought in its v2 pool at graduation ──
  const prepS = await budgets.prepare(account, { chain: 'bsc', kind: 'snipe', ceiling: 500 });
  const [ps] = tx.BUDGETS.decodeFunctionData('openBudget', prepS.calls.calls.at(-1).data);
  assert.equal(prepS.calls.calls[0].label, 'Approve the budget for WBNB', 'already wrapped: only the approval, for both budgets');
  assert.equal(tx.ERC20.decodeFunctionData('approve', prepS.calls.calls[0].data)[1], ps.totalMax + p.totalMax);
  const openS = '0x' + '02'.repeat(32);
  const openedS = { ...opened, totalMax: ps.totalMax, perTradeMax: ps.perTradeMax, periodMax: ps.periodMax, maxMcap: ps.maxMcap, validUntil: BigInt(ps.validUntil) };
  chain.land('bsc', openS, [evOpen(openedS, 8n)]);
  await budgets.confirm(account, prepS.budget.id, { tx_hash: openS });
  chain.setBudget('bsc', 8n, openedS);
  chain.hold(WBNB, owner, ps.totalMax + p.totalMax);
  chain.approve(WBNB, owner, CONTRACT.bsc, ps.totalMax + p.totalMax);
  cache._memory.clear(); await db.query('DELETE FROM cache');
  const columns = { graduating: { items: [{ token: GRAD, symbol: 'GRAD', launchpad: 'fourmeme', progress_pct: 91, tradable: true }, { token: '0x' + '99'.repeat(20), progress_pct: 40, tradable: true }] }, graduated: { items: [] } };
  live.live = async () => ({ columns });
  assert.deepEqual(await budgets.watchGraduations('bsc'), { candidates: 1, graduated: 0 }, 'only coins at least SNIPER_CHECK_AT_PCT sold');
  assert.equal(await budgets.runChecks(budgets.config()), 1);
  const { rows: [cand] } = await db.query('SELECT state, checks FROM meme_snipe_candidates WHERE token = $1', [GRAD]);
  assert.equal(cand.state, 'passed');
  assert.ok(cand.checks.every(c => c.source), 'every check names its source');
  // It graduates: the feed's graduated column, then its pool on PancakeSwap.
  columns.graduated.items = [{ token: GRAD }];
  assert.deepEqual(await budgets.watchGraduations('bsc'), { candidates: 1, graduated: 1 });
  pads.set(GRAD, 'graduated');
  chain.buyRate.set(GRAD, 10_000_000n);
  chain.pairs.set(`${GRAD}:${WBNB}`, { pair: '0x' + '9a'.repeat(20), coinReserve: 200_000_000n * E18, quoteReserve: 18n * E18 }); // $10,800 of WBNB
  const snipe = await budgets.fire('bsc', GRAD);
  assert.equal(snipe.sent, 1, JSON.stringify(snipe));
  const [gId, gToken, gVenue] = tx.BUDGETS.decodeFunctionData('buy', chain.sent.at(-1).tx.data);
  assert.deepEqual([gId, gToken.toLowerCase(), Number(gVenue)], [8n, GRAD, tx.VENUE.v2]);
  const { rows: [sniped] } = await db.query('SELECT state, recheck, mcap_at_graduation FROM meme_snipe_candidates WHERE token = $1', [GRAD]);
  assert.equal(sniped.state, 'sniped');
  assert.equal(BigInt(sniped.mcap_at_graduation), 18n * E18 * 10n ** 27n / (200_000_000n * E18), 'the pool\'s price times the supply');
  assert.ok(sniped.recheck.checks.find(c => c.check === 'liquidity').ok);
  assert.deepEqual(await budgets.fire('bsc', GRAD), { skipped: 'not a passed candidate that graduated, or already taken' }, 'once');

  // ── 6. Cancelling and withdrawing: the user's own calls; a cancelled budget read back ──
  const cancel = await budgets.cancel(account, bid);
  assert.deepEqual(cancel.calls.calls.map(c => c.label), ['Cancel the budget', 'Approve the budget for WBNB']);
  assert.equal(tx.BUDGETS.decodeFunctionData('cancelBudget', cancel.calls.calls[0].data)[0], 7n);
  assert.equal(tx.ERC20.decodeFunctionData('approve', cancel.calls.calls[1].data)[1], ps.totalMax, 'lowered to what the sniper budget still needs');
  const w = await budgets.withdraw(account, pos.id);
  assert.equal(tx.BUDGETS.decodeFunctionData('withdraw', w.calls.calls[0].data)[0].toLowerCase(), FOUR);
  chain.setBudget('bsc', 7n, { ...opened, owner: ethers.ZeroAddress });
  await budgets.reconcile();
  const { rows: [gone] } = await db.query('SELECT state FROM meme_budgets WHERE id = $1', [bid]);
  assert.equal(gone.state, 'cancelled');
  const listed = await budgets.list(account);
  assert.equal(listed.budgets.length, 2);
  const snipeView = listed.budgets.find(b => b.kind === 'snipe');
  assert.ok(snipeView.room, 'what it may spend now, from the contract');
  assert.match(snipeView.room.source, /Meme Budgets contract on BNB Chain/);
});
