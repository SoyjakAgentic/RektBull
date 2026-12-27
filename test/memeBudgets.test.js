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
  let signDown = false; // the executor's key can't sign (KMS down)
  let slowPopulate = 0; // ms the executor's transaction takes to prepare (a slow node), or a function giving them
  let populateWaits = 0, signed = 0;
  // A deadline a few seconds off, and a wait that ends just past it: the checks before a slow step have time, and the
  // deadline has passed once that step ends, however fast or slow the machine.
  const soon = () => Date.now() / 1000 + 2;
  const untilPast = notAfter => new Promise(r => setTimeout(r, Math.max(0, notAfter * 1000 + 50 - Date.now())));
  budgets._setExecutor(async name => ({
    address: executor,
    signer: {
      populateTransaction: async c => {
        const ms = typeof slowPopulate === 'function' ? slowPopulate() : slowPopulate;
        if (ms > 0) { populateWaits++; await new Promise(r => setTimeout(r, ms)); }
        return { to: c.to, data: c.data, value: 0n, chainId: { bsc: 56, base: 8453 }[name], nonce: c.nonce ?? nonce++, gasLimit: 400_000n, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1_000_000n, type: 2 };
      },
      signTransaction: t2 => { if (signDown) throw new Error('KMS: deadline exceeded'); signed++; return exec.signTransaction(t2); },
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
  assert.match(prep.disclosure.worst_case, /0\.25 WBNB \(about \$150\) in all.* a buy\. Trading is risky: only use money you can afford to lose\.$/);
  assert.match(prep.disclosure.launchpads, /four\.meme controls how it can be transferred/);
  assert.match(prep.disclosure.checks_rule, /RektBull's service, not the contract/);
  assert.match(prep.disclosure.exits, /nothing RektBull does can stop either \(only a coin's own code can stop its transfers/);
  // Base: Virtuals' token code keeps its controls after graduation, and a hold is more exposed than a wallet (MB2-1).
  const base = budgets.disclosure({ chain: 'base', kind: 'snipe', symbol: 'VIRTUAL', total: 100, day: 50, buy: 10, maxLossPct: 50 });
  assert.match(base.launchpads, /at any time, before and after graduation, block an address from receiving the coin and tax a contract's transfers of it at any rate/);
  assert.match(base.launchpads, /could be frozen there or taken by that tax: a coin in your own wallet is less exposed/);
  assert.match(base.launchpads, /not a claim that Virtuals has done it or would/);
  assert.doesNotMatch(base.launchpads, /Before a coin graduates/);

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
  let pausedWaits = 0, checkedAt = 0;
  adminServices.isPaused = async (...a) => { pausedWaits++; await untilPast(checkedAt); return realPaused.apply(adminServices, a); };
  try {
    checkedAt = soon();
    const slow = await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'b2'.repeat(32), { notAfter: checkedAt });
    assert.ok(slow, 'in time when written');
    assert.match((await budgets.fireCopy(slow)).skipped, /The copied buy was over 2 minutes old/, 'its deadline passed while it was checked');
    assert.ok(pausedWaits, 'the checks were slow');
  } finally { adminServices.isPaused = realPaused; }
  // And when it passes while a buy is prepared (a slow simulation): that buy isn't recorded or signed, nor any after it.
  const plainProvider = name => chain.provider({ bsc: 56, base: 8453 }[name]);
  let simWaits = 0, simAt = 0;
  budgets._setProvider(name => {
    const p = plainProvider(name), slow = Object.create(p);
    slow.call = async (t, ...r) => { if (String(t.from || '').toLowerCase() === executor) { simWaits++; await untilPast(simAt); } return p.call(t, ...r); };
    return slow;
  });
  try {
    const signedBefore = signed, sentBeforeSim = chain.sent.length, tradesBeforeSim = (await db.query('SELECT count(*)::int AS n FROM meme_budget_trades')).rows[0].n;
    simAt = soon();
    const prep = await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'b3'.repeat(32), { notAfter: simAt });
    const r = await budgets.fireCopy(prep);
    assert.match(r.results?.[0]?.skipped || '', /The copied buy was over 2 minutes old/, `its deadline passed while the buy was prepared: ${JSON.stringify(r)}`);
    assert.ok(simWaits, 'the simulation was slow');
    assert.equal(signed, signedBefore, 'nothing signed');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM meme_budget_trades')).rows[0].n, tradesBeforeSim, 'nothing recorded');
    assert.equal(chain.sent.length, sentBeforeSim, 'nothing sent');
  } finally { budgets._setProvider(plainProvider); }
  // And when it passes while the transaction is prepared (a slow node), once signed: neither recorded nor sent.
  const populatedAt = soon(), waitsBefore = populateWaits;
  slowPopulate = () => populatedAt * 1000 + 50 - Date.now();
  try {
    const tradesBefore = (await db.query('SELECT count(*)::int AS n FROM meme_budget_trades')).rows[0].n, sentBefore2 = chain.sent.length;
    const signedLate = await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'b4'.repeat(32), { notAfter: populatedAt });
    const r = await budgets.fireCopy(signedLate);
    assert.match(r.results?.[0]?.skipped || '', /The copied buy was over 2 minutes old/, `its deadline passed while the transaction was prepared: ${JSON.stringify(r)}`);
    assert.ok(populateWaits > waitsBefore, 'the node was slow');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM meme_budget_trades')).rows[0].n, tradesBefore, 'not recorded');
    assert.equal(chain.sent.length, sentBefore2, 'not sent');
  } finally { slowPopulate = 0; }
  assert.equal(chain.sent.length, sentBeforeLate, 'nothing sent');
  // And when it passes while the buy and its position are being recorded: the record is rolled back, nothing is sent,
  // and the open position is left as it was.
  const tx0 = db.tx, q0 = db.query;
  let recordWaits = 0, recordAt = 0;
  const slowRecord = async (sql, go) => { if (/INSERT INTO meme_budget_trades/.test(typeof sql === 'string' ? sql : sql?.text)) { recordWaits++; await untilPast(recordAt); } return go(); };
  db.query = (sql, params) => slowRecord(sql, () => q0.call(db, sql, params));
  db.tx = fn => tx0.call(db, async c => { c.query = (sql, ...rest) => slowRecord(sql, () => Object.getPrototypeOf(c).query.call(c, sql, ...rest)); try { return await fn(c); } finally { delete c.query; } });
  try {
    const posBefore = (await q0.call(db, 'SELECT * FROM meme_budget_positions WHERE id = $1', [pos.id])).rows[0];
    const tradesBefore = (await q0.call(db, 'SELECT count(*)::int AS n FROM meme_budget_trades')).rows[0].n;
    recordAt = soon();
    const recordedLate = await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'b5'.repeat(32), { notAfter: recordAt });
    const r = await budgets.fireCopy(recordedLate);
    assert.match(r.results?.[0]?.skipped || '', /The copied buy was over 2 minutes old/, `its deadline passed while it was recorded: ${JSON.stringify(r)}`);
    assert.ok(recordWaits, 'the record was slow');
    assert.equal((await q0.call(db, 'SELECT count(*)::int AS n FROM meme_budget_trades')).rows[0].n, tradesBefore, 'not recorded');
    assert.deepEqual((await q0.call(db, 'SELECT * FROM meme_budget_positions WHERE id = $1', [pos.id])).rows[0], posBefore, 'the position as it was');
  } finally { db.tx = tx0; db.query = q0; }
  assert.equal(chain.sent.length, sentBeforeLate, 'nothing sent');
  // Every private relay refuses the buy (or doesn't answer) until its deadline has passed: not sent publicly either,
  // and marked failed.
  const privateSend = require('../src/trade/privateSend');
  const posBeforeRelay = (await db.query('SELECT * FROM meme_budget_positions WHERE id = $1', [pos.id])).rows[0];
  let relayAt = 0, relayAsked = 0;
  env.memePrivateSend = { bsc: ['https://relay.example'] };
  privateSend._setTransport(async () => { relayAsked++; await untilPast(relayAt); return { error: { message: 'refused' } }; });
  // (A nonce of its own: with relays the nonce is the chain's pending count, which this stand-in keeps at 0.)
  let pending = 100_000;
  budgets._setProvider(name => { const p = plainProvider(name), q = Object.create(p); q.getTransactionCount = async () => pending; return q; });
  try {
    const sentBeforeRelay = chain.sent.length;
    relayAt = soon();
    const r = await budgets.fireCopy(await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'b6'.repeat(32), { notAfter: relayAt }));
    assert.ok(relayAsked, `the relay was asked: ${JSON.stringify(r)}`);
    assert.match(r.results?.[0]?.skipped || '', /The copied buy was over 2 minutes old/, `past its deadline once the relays refused it: ${JSON.stringify(r)}`);
    assert.equal(chain.sent.length, sentBeforeRelay, 'not sent publicly');
    const t = (await db.query(`SELECT state, error FROM meme_budget_trades ORDER BY id DESC LIMIT 1`)).rows[0];
    assert.equal(t.state, 'failed');
    assert.match(t.error, /every private relay refused it, and its deadline had passed/);
    await db.query(`UPDATE meme_budget_trades SET error = 'test: out of the way' WHERE id = (SELECT max(id) FROM meme_budget_trades)`);
    // A relay that times out may hold it: kept as sent (its nonce kept), not marked failed, but not sent publicly past
    // its deadline either (confirmTrades puts a no-op at its nonce after the grace period).
    pending++;
    const last = async () => (await db.query(`SELECT id, state, error, noop_due FROM meme_budget_trades ORDER BY id DESC LIMIT 1`)).rows[0];
    relayAt = soon(); relayAsked = 0;
    privateSend._setTransport(async () => { relayAsked++; await untilPast(relayAt); throw Object.assign(new Error('timeout of 5000ms exceeded'), { code: 'ECONNABORTED', request: {} }); });
    const sentBeforeTimeout = chain.sent.length;
    const r2 = await budgets.fireCopy(await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'b7'.repeat(32), { notAfter: relayAt }));
    assert.ok(relayAsked, `the relay was asked: ${JSON.stringify(r2)}`);
    assert.ok(!r2.results?.[0]?.skipped, `a relay that timed out may hold it: ${JSON.stringify(r2)}`);
    assert.equal(chain.sent.length, sentBeforeTimeout, 'not sent publicly past its deadline');
    assert.equal((await last()).state, 'sent', 'still tracked');
    await db.query(`UPDATE meme_budget_trades SET state = 'failed', error = 'test: out of the way' WHERE id = (SELECT max(id) FROM meme_budget_trades)`);
    // confirmTrades sends it publicly while the relays are still refusing it: it stays sent.
    pending++;
    relayAt = soon(); relayAsked = 0;
    privateSend._setTransport(async () => { relayAsked++; await db.query(`UPDATE meme_budget_trades SET public_at = now() WHERE id = (SELECT max(id) FROM meme_budget_trades)`); await untilPast(relayAt); return { error: { message: 'refused' } }; });
    const r3 = await budgets.fireCopy(await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'b8'.repeat(32), { notAfter: relayAt }));
    assert.ok(relayAsked, `the relay was asked: ${JSON.stringify(r3)}`);
    assert.ok(!r3.results?.[0]?.skipped, `already sent publicly: ${JSON.stringify(r3)}`);
    assert.equal((await last()).state, 'sent', 'not marked failed once sent publicly');
    await db.query(`UPDATE meme_budget_trades SET state = 'failed', error = 'test: out of the way' WHERE id = (SELECT max(id) FROM meme_budget_trades)`);
    // confirmTrades puts a no-op at its nonce while the relays are still refusing it: not marked failed, so its nonce
    // isn't handed to a later trade while that no-op may still land.
    pending++;
    relayAt = soon(); relayAsked = 0;
    privateSend._setTransport(async () => { relayAsked++; await db.query(`UPDATE meme_budget_trades SET noop_tx = '0x' || repeat('ce', 32) WHERE id = (SELECT max(id) FROM meme_budget_trades)`); await untilPast(relayAt); return { error: { message: 'refused' } }; });
    {
      const sentNow = chain.sent.length;
      const r4 = await budgets.fireCopy(await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'b9'.repeat(32), { notAfter: relayAt }));
      assert.ok(relayAsked, `the relay was asked: ${JSON.stringify(r4)}`);
      assert.equal(chain.sent.length, sentNow, 'not sent publicly past its deadline');
      assert.equal((await last()).state, 'sent', 'not marked failed while a no-op at its nonce is out');
    }
    await db.query(`UPDATE meme_budget_trades SET state = 'failed', error = 'test: out of the way', noop_tx = NULL WHERE id = (SELECT max(id) FROM meme_budget_trades)`);
    // RektBull's emergency stop comes on while the relays are being asked: read again after them, so the buy isn't sent
    // publicly; every relay refused it, so it's marked failed.
    {
      const stops = require('../src/admin/stops'), admin = { wallet: '0x' + 'ad'.repeat(20), reason: 'test' };
      pending++;
    relayAsked = 0;
      privateSend._setTransport(async () => { relayAsked++; await stops.set('auto_trading', true, admin); return { error: { message: 'refused' } }; });
      const sentNow = chain.sent.length;
      let r5;
      try { r5 = await budgets.fireCopy(await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'ba'.repeat(32), { notAfter: Date.now() / 1000 + 600 })); } finally { await stops.set('auto_trading', false, admin); }
      assert.ok(relayAsked, `the relay was asked: ${JSON.stringify(r5)}`);
      assert.equal(chain.sent.length, sentNow, 'not sent publicly under the stop');
      const t5 = await last();
      assert.equal(t5.state, 'failed');
      assert.match(t5.error, /every private relay refused it, and RektBull's emergency stop is on/);
      await db.query(`UPDATE meme_budget_trades SET error = 'test: out of the way' WHERE id = $1`, [t5.id]);
    }
    // The public send errs after the relays: kept as sent when the node already has it or its nonce is used. Any other
    // error fails it when every relay plainly refused it (so an exit isn't held for 30 minutes behind a nonce nothing
    // holds); after a relay that didn't answer plainly (it may hold it), it's kept as sent with a no-op decided in its place.
    const publicErr = async (relay, error, state, what, hh, noopDue = false) => {
      pending++;
    relayAt = soon(); relayAsked = 0;
      privateSend._setTransport(relay);
      // The error as ethers makes it from the node's reply ("already known" becomes "could not coalesce error").
      const rpc = new ethers.JsonRpcProvider('http://127.0.0.1:1', 1, { staticNetwork: true });
      chain.broadcastError = rpc.getRpcError({ method: 'eth_sendRawTransaction', params: ['0x00'], id: 1, jsonrpc: '2.0' }, { id: 1, jsonrpc: '2.0', error: { code: -32000, message: error } });
      rpc.destroy();
      let r; try { r = await budgets.fireCopy(await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + hh.repeat(32), { notAfter: Date.now() / 1000 + 60 })); } finally { delete chain.broadcastError; }
      assert.ok(relayAsked, `the relay was asked: ${JSON.stringify(r)}`);
      assert.equal((await last()).state, state, what);
      assert.equal((await last()).noop_due, noopDue, `${what}: a no-op decided in its place only when a relay may hold it`);
      await db.query(`DELETE FROM meme_budget_trades WHERE id = (SELECT max(id) FROM meme_budget_trades)`); // (out of the way: the next is the same buy)
    };
    const refuses = async () => { relayAsked++; return { error: { message: 'refused' } }; };
    const timesOut = async () => { relayAsked++; throw Object.assign(new Error('timeout of 5000ms exceeded'), { code: 'ECONNABORTED', request: {} }); };
    await publicErr(refuses, 'nonce too low', 'sent', 'its nonce is used: most likely it landed', 'e1');
    await publicErr(refuses, 'already known', 'sent', 'the node already has it', 'e2');
    await publicErr(timesOut, 'nonce too low', 'sent', 'its nonce is used, after a relay timed out', 'e3');
    await publicErr(timesOut, 'insufficient funds for gas', 'sent', 'refused after a relay timed out: the relay may hold it', 'e5', true);
    await publicErr(refuses, 'insufficient funds for gas', 'failed', 'nothing may hold it', 'e4');
    // The usual way can't be reached after the relays refused it: a relay or the node may have it. Kept as sent and due
    // a retry (confirmTrades sends it again while it's under 30 minutes old), not failed.
    {
      pending++; relayAsked = 0;
      privateSend._setTransport(refuses);
      chain.broadcastError = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED' });
      let r; try { r = await budgets.fireCopy(await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'e6'.repeat(32), { notAfter: Date.now() / 1000 + 60 })); } finally { delete chain.broadcastError; }
      assert.ok(relayAsked, `the relay was asked: ${JSON.stringify(r)}`);
      const t6 = (await db.query(`SELECT state, public_at, public_retry FROM meme_budget_trades ORDER BY id DESC LIMIT 1`)).rows[0];
      assert.ok(t6.state === 'sent' && t6.public_at && t6.public_retry, `kept, due a retry: ${JSON.stringify(t6)}`);
      await db.query(`DELETE FROM meme_budget_trades WHERE id = (SELECT max(id) FROM meme_budget_trades)`); // (out of the way: the next is the same buy)
    }
    // Refused the usual way while a no-op is out at its nonce (confirmTrades put one there meanwhile): not failed, so its
    // nonce isn't handed to a later trade while that no-op may still land.
    {
      pending++; relayAsked = 0;
      privateSend._setTransport(async () => { relayAsked++; await db.query(`UPDATE meme_budget_trades SET noop_tx = '0x' || repeat('cf', 32) WHERE id = (SELECT max(id) FROM meme_budget_trades)`); return { error: { message: 'refused' } }; });
      const rpc4 = new ethers.JsonRpcProvider('http://127.0.0.1:1', 1, { staticNetwork: true });
      chain.broadcastError = rpc4.getRpcError({ method: 'eth_sendRawTransaction', params: ['0x00'], id: 1, jsonrpc: '2.0' }, { id: 1, jsonrpc: '2.0', error: { code: -32000, message: 'insufficient funds for gas' } });
      rpc4.destroy();
      let r; try { r = await budgets.fireCopy(await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'e7'.repeat(32), { notAfter: Date.now() / 1000 + 60 })); } finally { delete chain.broadcastError; }
      assert.ok(relayAsked, `the relay was asked: ${JSON.stringify(r)}`);
      assert.equal((await last()).state, 'sent', 'not failed while a no-op at its nonce is out');
      await db.query(`DELETE FROM meme_budget_trades WHERE id = (SELECT max(id) FROM meme_budget_trades)`); // (out of the way)
    }
    // confirmTrades decided a no-op in its place while the relays were asked (noop_due): not sent the usual way after
    // them, since that no-op may be out at its nonce.
    {
      pending++; relayAsked = 0;
      privateSend._setTransport(async () => { relayAsked++; await db.query(`UPDATE meme_budget_trades SET noop_due = true WHERE id = (SELECT max(id) FROM meme_budget_trades)`); return { error: { message: 'refused' } }; });
      const sentNow = chain.sent.length;
      const r = await budgets.fireCopy(await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'e8'.repeat(32), { notAfter: Date.now() / 1000 + 60 }));
      assert.ok(relayAsked, `the relay was asked: ${JSON.stringify(r)}`);
      assert.equal(chain.sent.length, sentNow, 'not sent the usual way once a no-op is decided in its place');
      const t8 = (await db.query(`SELECT state, public_at, noop_due FROM meme_budget_trades ORDER BY id DESC LIMIT 1`)).rows[0];
      assert.ok(t8.state === 'sent' && !t8.public_at && t8.noop_due, `left to confirmTrades and its no-op: ${JSON.stringify(t8)}`);
      await db.query(`DELETE FROM meme_budget_trades WHERE id = (SELECT max(id) FROM meme_budget_trades)`); // (out of the way)
    }
    // Sent the usual way, and the database write after it fails: not taken for the node's refusal, so not failed.
    {
      pending++; relayAsked = 0;
      privateSend._setTransport(refuses);
      const q0 = db.query;
      db.query = function (sql, ...rest) { if (/SET public_retry = false WHERE tx_hash/.test(sql)) { db.query = q0; return Promise.reject(new Error('the database went away')); } return q0.call(this, sql, ...rest); };
      const sentNow = chain.sent.length;
      try { await budgets.fireCopy(await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'e9'.repeat(32), { notAfter: Date.now() / 1000 + 60 })).catch(() => null); } finally { db.query = q0; }
      assert.ok(relayAsked);
      assert.equal(chain.sent.length, sentNow + 1, 'sent the usual way');
      assert.equal((await last()).state, 'sent', 'sent: a failed write after it doesn\'t fail it');
      await db.query(`DELETE FROM meme_budget_trades WHERE id = (SELECT max(id) FROM meme_budget_trades)`); // (out of the way)
    }
    // confirmTrades sends a privately sent trade the usual way after the grace period: an RPC that can't be reached
    // keeps it sent (the relay may have landed it), to be tried again; the node's refusal fails it; 30 minutes unseen too.
    const { rows: [old] } = await db.query(`SELECT * FROM meme_budget_trades WHERE raw_tx IS NOT NULL ORDER BY id DESC LIMIT 1`);
    const unseen = '0x' + 'ab'.repeat(32);
    await db.query(`UPDATE meme_budget_trades SET state = 'sent', sent_via = 'private', public_at = NULL, not_after = NULL, tx_hash = $2, created_at = now() - interval '20 seconds' WHERE id = $1`, [old.id, unseen]);
    const row = async () => (await db.query(`SELECT state, public_at, public_retry, error FROM meme_budget_trades WHERE id = $1`, [old.id])).rows[0];
    chain.broadcastError = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED' });
    try { await budgets.confirmTrades(); } finally { delete chain.broadcastError; }
    let tr = await row();
    assert.ok(tr.state === 'sent' && tr.public_at && tr.public_retry, 'kept, still marked as maybe sent the usual way, and due a retry');
    // Its sender, finding every relay refused it past the deadline, doesn't mark it not sent: it may be out there.
    assert.equal((await db.query(`UPDATE meme_budget_trades SET state = 'failed' WHERE id = $1 AND state = 'sent' AND public_at IS NULL`, [old.id])).rowCount, 0);
    // RektBull's emergency stop: a buy due a retry isn't sent again while it's on (a retry is a new send); a sale is, like
    // every exit. In the buy's place, a no-op at its nonce (a relay may still hold the buy), so later trades aren't held.
    const isNoOp = (raw, msg) => {
      const n = ethers.Transaction.from(raw), o = ethers.Transaction.from(old.raw_tx);
      assert.ok(n.to.toLowerCase() === executor && n.value === 0n && n.data === '0x' && n.nonce === o.nonce && n.maxFeePerGas > o.maxFeePerGas && n.maxPriorityFeePerGas > o.maxPriorityFeePerGas, msg);
    };
    const noopOf = async () => (await db.query(`SELECT noop_tx, noop_raw FROM meme_budget_trades WHERE id = $1`, [old.id])).rows[0];
    const stops = require('../src/admin/stops'), admin = { wallet: '0x' + 'ad'.repeat(20), reason: 'test' };
    await stops.set('auto_trading', true, admin);
    try {
      await db.query(`UPDATE meme_budget_trades SET side = 'buy' WHERE id = $1`, [old.id]);
      const sentAtStop = chain.sent.length;
      await budgets.confirmTrades();
      assert.equal(chain.sent.length, sentAtStop + 1, 'one transaction sent under the stop');
      assert.notEqual(chain.sent[sentAtStop].raw, old.raw_tx, 'not the buy');
      isNoOp(chain.sent[sentAtStop].raw, 'a no-op at the buy\'s nonce, with a higher fee');
      const n1 = await noopOf();
      assert.equal(n1.noop_tx, ethers.keccak256(chain.sent[sentAtStop].raw), 'recorded before it\'s sent');
      await budgets.confirmTrades();
      assert.equal(chain.sent.at(-1).raw, n1.noop_raw, 'the same no-op sent again at the next pass, never the buy');
      // Not mined 10 minutes on: re-signed at the same nonce with a higher fee, the one it replaces kept (OPEN_ITEMS 13;
      // dexBudgets.test.js covers the ceiling and the owners' alert).
      {
        await db.query(`UPDATE meme_budget_trades SET noop_at = now() - interval '11 minutes' WHERE id = $1`, [old.id]);
        await budgets.confirmTrades();
        const n2 = (await db.query(`SELECT noop_tx, noop_raw, noop_prev FROM meme_budget_trades WHERE id = $1`, [old.id])).rows[0];
        assert.notEqual(n2.noop_tx, n1.noop_tx, 're-signed');
        isNoOp(n2.noop_raw, 'still a no-op at the buy\'s nonce');
        assert.equal(chain.sent.at(-1).raw, n2.noop_raw, 'the new one sent');
        const fee = raw => ethers.Transaction.from(raw).maxFeePerGas ?? ethers.Transaction.from(raw).gasPrice;
        assert.ok(fee(n2.noop_raw) * 100n >= fee(n1.noop_raw) * 110n, 'at a fee at least 10% higher');
        assert.deepEqual(n2.noop_prev, [n1.noop_tx], 'the one it replaced kept');
        await db.query(`UPDATE meme_budget_trades SET noop_prev = '{}', noop_at = NULL WHERE id = $1`, [old.id]);
      }
      await db.query(`UPDATE meme_budget_trades SET side = 'sell', noop_tx = NULL, noop_raw = NULL WHERE id = $1`, [old.id]);
      const sentAtSale = chain.sent.length;
      await budgets.confirmTrades();
      assert.equal(chain.sent.length, sentAtSale + 1, 'a sale is sent again under the stop');
      assert.equal(chain.sent.at(-1).raw, old.raw_tx, 'the sale itself');
      assert.equal((await row()).public_retry, false);
    } finally {
      await stops.set('auto_trading', false, admin);
      await db.query(`UPDATE meme_budget_trades SET side = $2, public_retry = true WHERE id = $1`, [old.id, old.side]);
    }
    // The stop is read at each retry, not once a pass: one that comes on while the pass waits on a receipt holds the
    // buy too (a no-op in its place). (No deadline here: that would hold it on its own.)
    await db.query(`UPDATE meme_budget_trades SET side = 'buy', not_after = NULL WHERE id = $1`, [old.id]);
    {
      const sentNow = chain.sent.length;
      budgets._setProvider(name => { const p = plainProvider(name), q = Object.create(p); q.getTransactionCount = async () => pending; q.getTransactionReceipt = async h => { await stops.set('auto_trading', true, admin); return p.getTransactionReceipt(h); }; return q; });
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(name => { const p = plainProvider(name), q = Object.create(p); q.getTransactionCount = async () => pending; return q; }); await stops.set('auto_trading', false, admin); }
      assert.equal(chain.sent.length, sentNow + 1);
      isNoOp(chain.sent.at(-1).raw, 'the stop came on during the pass: not the buy, a no-op in its place');
    }
    await db.query(`UPDATE meme_budget_trades SET side = $2, noop_tx = NULL, noop_raw = NULL, public_retry = true WHERE id = $1`, [old.id, old.side]);
    // Nor is a copy buy sent again past its own deadline, as its sender keeps to.
    await db.query(`UPDATE meme_budget_trades SET side = 'buy', not_after = now() - interval '1 minute' WHERE id = $1`, [old.id]);
    {
      const sentAtDeadline = chain.sent.length;
      await budgets.confirmTrades();
      assert.equal(chain.sent.length, sentAtDeadline + 1);
      isNoOp(chain.sent.at(-1).raw, 'no copy buy sent again past its deadline: a no-op in its place');
      // Once the no-op has landed, the buy can't: failed, and its position read back (a read that fails doesn't stop
      // the pass: the position is read again later).
      chain.receipts.set((await noopOf()).noop_tx, { status: 1, logs: [] });
      const { rows: [heldPos] } = await db.query(`SELECT id FROM meme_budget_positions ORDER BY id LIMIT 1`);
      assert.ok(heldPos, 'a position to read back');
      await db.query(`UPDATE meme_budget_trades SET position_id = $2 WHERE id = $1`, [old.id, heldPos.id]);
      const counted = name => { const q = Object.create(plainProvider(name)); q.getTransactionCount = async () => pending; return q; };
      budgets._setProvider(name => { const q = Object.create(counted(name)); q.call = async () => { throw new Error('the position couldn\'t be read'); }; return q; });
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(counted); await db.query(`UPDATE meme_budget_trades SET position_id = $2 WHERE id = $1`, [old.id, old.position_id]); }
      assert.equal((await row()).state, 'failed');
      assert.match((await row()).error, /a no-op used its place/);
    }
    await db.query(`UPDATE meme_budget_trades SET state = 'sent', error = NULL, side = $2, not_after = NULL, noop_tx = NULL, noop_raw = NULL, public_retry = true WHERE id = $1`, [old.id, old.side]);
    // The first send the usual way is a new send too (the relays may never have taken the trade): a buy isn't sent the
    // usual way at all under the stop, nor a copy buy past its deadline. A no-op at its nonce instead.
    for (const [what, set, stopOn] of [['under the stop', 'not_after = NULL', true], ['past its deadline', `not_after = now() - interval '1 minute'`, false]]) {
      await db.query(`UPDATE meme_budget_trades SET side = 'buy', ${set}, public_at = NULL, public_retry = false WHERE id = $1`, [old.id]);
      if (stopOn) await stops.set('auto_trading', true, admin);
      const sentNow = chain.sent.length;
      try { await budgets.confirmTrades(); } finally { if (stopOn) await stops.set('auto_trading', false, admin); }
      assert.equal(chain.sent.length, sentNow + 1, what);
      isNoOp(chain.sent.at(-1).raw, `never sent the usual way, ${what}: not the buy, a no-op in its place`);
      assert.equal((await row()).public_at, null, 'not marked as maybe sent the usual way');
      await db.query(`UPDATE meme_budget_trades SET noop_tx = NULL, noop_raw = NULL, not_after = NULL WHERE id = $1`, [old.id]);
    }
    // Claimed, the attempt stays due a retry until its outcome is recorded: one cut short (the worker stopped mid-send)
    // is tried again at the next pass, not taken as sent.
    await db.query(`UPDATE meme_budget_trades SET side = $2, public_at = NULL, public_retry = false WHERE id = $1`, [old.id, old.side]);
    {
      let during;
      const sentNow = chain.sent.length;
      budgets._setProvider(name => { const p = (name => { const p = plainProvider(name), q = Object.create(p); q.getTransactionCount = async () => pending; return q; })(name), q = Object.create(p); q.broadcastTransaction = async raw => { during = await row(); return p.broadcastTransaction(raw); }; return q; });
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(name => { const p = plainProvider(name), q = Object.create(p); q.getTransactionCount = async () => pending; return q; }); }
      assert.ok(during && during.public_at && during.public_retry === true, 'while it\'s being sent: due a retry, should the worker stop here');
      assert.equal(chain.sent.length, sentNow + 1);
      assert.equal(chain.sent.at(-1).raw, old.raw_tx, 'the trade itself, the first time');
      assert.equal((await row()).public_retry, false, 'sent: no retry');
    }
    // Refused the usual way while the executor's key can't sign (KMS down): the no-op decided in its place is kept
    // (noop_due), and signed and sent at the next pass.
    await db.query(`UPDATE meme_budget_trades SET public_at = NULL, public_retry = false WHERE id = $1`, [old.id]);
    {
      const rpc3 = new ethers.JsonRpcProvider('http://127.0.0.1:1', 1, { staticNetwork: true });
      chain.broadcastError = rpc3.getRpcError({ method: 'eth_sendRawTransaction', params: ['0x00'], id: 1, jsonrpc: '2.0' }, { id: 1, jsonrpc: '2.0', error: { code: -32000, message: 'insufficient funds for gas' } });
      rpc3.destroy();
      signDown = true;
      try { await budgets.confirmTrades(); } finally { delete chain.broadcastError; signDown = false; }
      const k = (await db.query(`SELECT state, noop_tx, noop_due, public_retry FROM meme_budget_trades WHERE id = $1`, [old.id])).rows[0];
      assert.ok(k.state === 'sent' && !k.noop_tx && k.noop_due && !k.public_retry, `refused, no no-op signed yet: kept, the no-op due (${JSON.stringify(k)})`);
      const sentNow = chain.sent.length;
      await budgets.confirmTrades();
      assert.equal(chain.sent.length, sentNow + 1);
      isNoOp(chain.sent.at(-1).raw, 'the no-op at the next pass, not the refused trade sent again');
    }
    await db.query(`UPDATE meme_budget_trades SET noop_tx = NULL, noop_raw = NULL, noop_due = false, public_retry = true WHERE id = $1`, [old.id]);
    // Refused the usual way, and the pass is cut short while it records the no-op in its place: still due a retry (its
    // retry mark is cleared only after the outcome is recorded), not taken as sent with nothing in its place.
    {
      const rpc5 = new ethers.JsonRpcProvider('http://127.0.0.1:1', 1, { staticNetwork: true });
      chain.broadcastError = rpc5.getRpcError({ method: 'eth_sendRawTransaction', params: ['0x00'], id: 1, jsonrpc: '2.0' }, { id: 1, jsonrpc: '2.0', error: { code: -32000, message: 'insufficient funds for gas' } });
      rpc5.destroy();
      const q0 = db.query;
      db.query = function (sql, ...rest) { if (/SET noop_tx = \$2/.test(sql)) return Promise.reject(new Error('the worker stopped')); return q0.call(this, sql, ...rest); };
      try { await budgets.confirmTrades().catch(() => null); } finally { db.query = q0; delete chain.broadcastError; }
      const k = (await db.query(`SELECT state, noop_tx, public_retry FROM meme_budget_trades WHERE id = $1`, [old.id])).rows[0];
      assert.ok(k.state === 'sent' && !k.noop_tx && k.public_retry, `cut short: due a retry at the next pass (${JSON.stringify(k)})`);
    }
    await db.query(`UPDATE meme_budget_trades SET noop_tx = NULL, noop_raw = NULL, noop_due = false, public_retry = true WHERE id = $1`, [old.id]);
    // A receipt read that errs in any way (not only an unreachable RPC) decides nothing: not taken for "not landed", so
    // one past 30 minutes isn't settled (a no-op in its place) on an error.
    await db.query(`UPDATE meme_budget_trades SET created_at = now() - interval '31 minutes' WHERE id = $1`, [old.id]);
    {
      const sentNow = chain.sent.length;
      const counted = name => { const q = Object.create(plainProvider(name)); q.getTransactionCount = async () => pending; return q; };
      budgets._setProvider(name => { const q = Object.create(counted(name)); q.getTransactionReceipt = async () => { throw new Error('invalid JSON-RPC response'); }; return q; });
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(counted); }
      assert.equal(chain.sent.length, sentNow, 'nothing sent on a receipt that couldn\'t be read');
      const k = (await db.query(`SELECT state, noop_tx, noop_due FROM meme_budget_trades WHERE id = $1`, [old.id])).rows[0];
      assert.ok(k.state === 'sent' && !k.noop_tx && !k.noop_due, `nothing decided (${JSON.stringify(k)})`);
    }
    await db.query(`UPDATE meme_budget_trades SET created_at = now() - interval '20 seconds' WHERE id = $1`, [old.id]);
    // Its sender decides a no-op in its place after this pass read it (refused after a relay that didn't answer
    // plainly): the pass doesn't send the trade the usual way over that decision; the no-op follows at the next pass.
    {
      const sentNow = chain.sent.length;
      const counted = name => { const q = Object.create(plainProvider(name)); q.getTransactionCount = async () => pending; return q; };
      budgets._setProvider(name => {
        const p = counted(name), q = Object.create(p);
        q.getTransactionReceipt = async h => { if (h === unseen) await db.query(`UPDATE meme_budget_trades SET noop_due = true WHERE id = $1`, [old.id]); return p.getTransactionReceipt(h); };
        return q;
      });
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(counted); }
      assert.equal(chain.sent.length, sentNow, 'not sent over a no-op decided meanwhile');
      await budgets.confirmTrades();
      assert.equal(chain.sent.length, sentNow + 1);
      isNoOp(chain.sent.at(-1).raw, 'the no-op at the next pass');
    }
    await db.query(`UPDATE meme_budget_trades SET noop_tx = NULL, noop_raw = NULL, noop_due = false, public_retry = true WHERE id = $1`, [old.id]);
    // A chain whose RPC can't be reached holds up no other: up to 100 trades per chain, and once one of a chain's
    // receipts can't be read, its others wait for the next pass.
    await db.query(
      `INSERT INTO meme_budget_trades (budget_id, chain, side, token, venue, amount_in, min_out, reason, tx_hash, state, sent_via)
       SELECT t.budget_id, c.chain, t.side, t.token, t.venue, t.amount_in, t.min_out, 'test: one chain down', '0x' || lpad(to_hex(g + c.k), 64, '0'), 'sent', 'public'
         FROM meme_budget_trades t, generate_series(1, 101) g, (VALUES ('bsc', 0), ('base', 1000)) c(chain, k) WHERE t.id = $1 AND (c.chain = 'bsc' OR g = 101)`, [old.id]);
    const asked = { bsc: 0, base: [] };
    const live = plainProvider;
    await db.query(`UPDATE meme_budget_trades SET state = 'landed' WHERE id = $1`, [old.id]); // out of this pass
    budgets._setProvider(name => {
      const q = Object.create(live(name));
      q.getTransactionReceipt = async h => {
        if (name === 'bsc') { asked.bsc++; throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED' }); }
        asked.base.push(h); return null;
      };
      return q;
    });
    try { await budgets.confirmTrades(); } finally { budgets._setProvider(live); }
    assert.ok(asked.base.includes('0x' + (1101).toString(16).padStart(64, '0')), 'the other chain\'s newest trade is read');
    assert.equal(asked.bsc, 1, 'the chain that can\'t be reached is asked once a pass');
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM meme_budget_trades WHERE reason = 'test: one chain down' AND state = 'sent'`)).rows[0].n, 102, 'none settled');
    await db.query(`DELETE FROM meme_budget_trades WHERE reason = 'test: one chain down'`);
    await db.query(`UPDATE meme_budget_trades SET state = 'sent' WHERE id = $1`, [old.id]);
    const rpc2 = new ethers.JsonRpcProvider('http://127.0.0.1:1', 1, { staticNetwork: true });
    chain.broadcastError = rpc2.getRpcError({ method: 'eth_sendRawTransaction', params: ['0x00'], id: 1, jsonrpc: '2.0' }, { id: 1, jsonrpc: '2.0', error: { code: -32000, message: 'insufficient funds for gas' } });
    rpc2.destroy();
    try { await budgets.confirmTrades(); } finally { delete chain.broadcastError; }
    // Refused the usual way: it can't land from there, but a relay may still hold it, and later trades may be signed
    // above its nonce. Not failed with its nonce a gap: a no-op at it in its place (sent again at each pass), and failed
    // once that lands.
    tr = { ...(await row()), ...(await noopOf()) };
    assert.ok(tr.state === 'sent' && tr.noop_tx, 'the node refused it: a no-op in its place, not failed');
    chain.receipts.delete(tr.noop_tx); // the stand-in chain kept an earlier no-op's receipt: same nonce and fees, same signature
    {
      const sentNow = chain.sent.length;
      await budgets.confirmTrades();
      assert.equal(chain.sent.length, sentNow + 1);
      isNoOp(chain.sent.at(-1).raw, 'the no-op sent again at the next pass, never the trade');
    }
    chain.receipts.set(tr.noop_tx, { status: 1, logs: [] });
    await budgets.confirmTrades();
    assert.match((await row()).error, /a no-op used its place/);
    // Due a retry but past 30 minutes: not sent again (it may be out there). Its nonce isn't left a gap that the
    // executor's later trades would wait behind: a no-op at it, and failed once that lands.
    await db.query(`UPDATE meme_budget_trades SET state = 'sent', error = NULL, noop_tx = NULL, noop_raw = NULL, public_at = now(), public_retry = true, created_at = now() - interval '31 minutes' WHERE id = $1`, [old.id]);
    let sentBefore = chain.sent.length;
    await budgets.confirmTrades();
    assert.equal(chain.sent.length, sentBefore + 1, 'one transaction past 30 minutes');
    isNoOp(chain.sent.at(-1).raw, 'no retry past 30 minutes: a no-op at its nonce');
    assert.equal((await row()).state, 'sent', 'kept until the no-op lands');
    chain.receipts.set((await noopOf()).noop_tx, { status: 1, logs: [] });
    await budgets.confirmTrades();
    assert.match((await row()).error, /a no-op used its place/);
    // After 2 hours with nothing landed: a no-op that was signed could still land, so while the account's mined count
    // isn't past the trade's nonce, it stays sent (its nonce held); once it is, failed as it is.
    await db.query(`UPDATE meme_budget_trades SET state = 'sent', error = NULL, noop_tx = '0x' || repeat('cd', 32), created_at = now() - interval '121 minutes' WHERE id = $1`, [old.id]);
    {
      const base2 = name => { const p = plainProvider(name), q = Object.create(p); q.getTransactionCount = async () => pending; return q; };
      const mined = n => budgets._setProvider(name => { const q = Object.create(base2(name)); q.getTransactionCount = async () => n; return q; });
      const at = Number(ethers.Transaction.from(old.raw_tx).nonce);
      mined(at);
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(base2); }
      assert.equal((await row()).state, 'sent', 'its no-op could still land: kept, its nonce held');
      // The count can't be read (the node replies with an error): that chain waits for the next pass, and the pass
      // finishes (the trade service's later steps aren't skipped).
      budgets._setProvider(name => { const q = Object.create(base2(name)); q.getTransactionCount = async () => { throw Object.assign(new Error('could not coalesce error'), { error: { code: -32603, message: 'internal error' } }); }; return q; });
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(base2); }
      assert.equal((await row()).state, 'sent', 'nothing decided on a count that couldn\'t be read');
      // The count is past its nonce, but the trade itself landed between the two reads: not failed (the next pass
      // reads its receipt).
      {
        let reads = 0;
        budgets._setProvider(name => {
          const q = Object.create(base2(name));
          q.getTransactionCount = async () => at + 1;
          q.getTransactionReceipt = async h => (h === unseen ? (reads++ ? { status: 1, logs: [] } : null) : base2(name).getTransactionReceipt(h));
          return q;
        });
        try { await budgets.confirmTrades(); } finally { budgets._setProvider(base2); }
        assert.equal(reads, 2, 'read again before failing it');
        assert.equal((await row()).state, 'sent', 'landed between the reads: not failed');
      }
      mined(at + 1);
      sentBefore = chain.sent.length;
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(base2); }
    }
    assert.equal(chain.sent.length, sentBefore, 'nothing sent after 2 hours');
    assert.match((await row()).error, /wasn't seen onchain within 30 minutes/);
    // After 2 hours with no no-op ever signed (KMS down all that time, or no pass ran): not failed while its nonce is
    // unused, since later trades (exits included) may already be queued behind it. Kept, with a no-op at its nonce once
    // one can be signed; failed only once the account's mined count is past it.
    await db.query(`UPDATE meme_budget_trades SET state = 'sent', error = NULL, noop_tx = NULL, noop_raw = NULL, noop_due = false, public_retry = false, created_at = now() - interval '121 minutes' WHERE id = $1`, [old.id]);
    {
      const base2 = name => { const p = plainProvider(name), q = Object.create(p); q.getTransactionCount = async () => pending; return q; };
      const mined = n => budgets._setProvider(name => { const q = Object.create(base2(name)); q.getTransactionCount = async () => n; return q; });
      const at = Number(ethers.Transaction.from(old.raw_tx).nonce);
      mined(at);
      signDown = true;
      try { await budgets.confirmTrades(); } finally { signDown = false; budgets._setProvider(base2); }
      let r = (await db.query(`SELECT state, noop_tx, noop_raw, noop_due FROM meme_budget_trades WHERE id = $1`, [old.id])).rows[0];
      assert.ok(r.state === 'sent' && !r.noop_tx && r.noop_due, `KMS down past 2 hours: kept, its nonce held, a no-op still due: ${JSON.stringify(r)}`);
      mined(at);
      const mark = chain.sent.length;
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(base2); }
      r = (await db.query(`SELECT state, noop_tx, noop_raw FROM meme_budget_trades WHERE id = $1`, [old.id])).rows[0];
      assert.ok(r.state === 'sent' && r.noop_tx && chain.sent.slice(mark).some(x => x.raw === r.noop_raw), 'signed and sent once KMS is back');
      chain.receipts.delete(r.noop_tx); // (the same bytes as the no-op landed above: not this time)
      mined(at + 1);
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(base2); }
    }
    assert.match((await row()).error, /wasn't seen onchain within 30 minutes/, 'failed once its nonce is used');
    await db.query(`UPDATE meme_budget_trades SET noop_due = false WHERE id = $1`, [old.id]);
    // A no-op is only ever signed by the account that signed the trade: with another executor now, none, failed as it is.
    await db.query(`UPDATE meme_budget_trades SET state = 'sent', error = NULL, noop_tx = NULL, noop_raw = NULL, created_at = now() - interval '31 minutes' WHERE id = $1`, [old.id]);
    const raw0 = old.raw_tx;
    {
      const o = ethers.Transaction.from(raw0);
      old.raw_tx = await ethers.Wallet.createRandom().signTransaction({ to: o.to, data: o.data, value: o.value, nonce: o.nonce, chainId: o.chainId, gasLimit: o.gasLimit, maxFeePerGas: o.maxFeePerGas, maxPriorityFeePerGas: o.maxPriorityFeePerGas, type: 2 });
    }
    await db.query(`UPDATE meme_budget_trades SET raw_tx = $2 WHERE id = $1`, [old.id, old.raw_tx]);
    sentBefore = chain.sent.length;
    await budgets.confirmTrades();
    assert.equal(chain.sent.length, sentBefore, 'no no-op from another account');
    assert.match((await row()).error, /wasn't seen onchain within 30 minutes/);
    // The same past 2 hours with a no-op decided and its nonce unused: failed as it is (that nonce isn't this account's).
    await db.query(`UPDATE meme_budget_trades SET state = 'sent', error = NULL, noop_due = true, created_at = now() - interval '121 minutes' WHERE id = $1`, [old.id]);
    {
      const base2 = name => { const p = plainProvider(name), q = Object.create(p); q.getTransactionCount = async () => pending; return q; };
      budgets._setProvider(name => { const q = Object.create(base2(name)); q.getTransactionCount = async () => Number(ethers.Transaction.from(old.raw_tx).nonce); return q; });
      sentBefore = chain.sent.length;
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(base2); }
    }
    assert.equal(chain.sent.length, sentBefore, 'no no-op from another account, past 2 hours either');
    assert.match((await row()).error, /wasn't seen onchain within 30 minutes/);
    await db.query(`UPDATE meme_budget_trades SET noop_due = false WHERE id = $1`, [old.id]);
    // Nor is one held by the stop or its deadline left sent: with no no-op possible, failed.
    await db.query(`UPDATE meme_budget_trades SET state = 'sent', error = NULL, side = 'buy', not_after = now() - interval '1 minute', public_at = NULL, public_retry = false, created_at = now() - interval '20 seconds' WHERE id = $1`, [old.id]);
    sentBefore = chain.sent.length;
    await budgets.confirmTrades();
    assert.equal(chain.sent.length, sentBefore, 'neither the buy nor a no-op');
    assert.match((await row()).error, /no no-op can be signed in its place/);
    await db.query(`UPDATE meme_budget_trades SET side = $2, not_after = NULL, public_at = now() WHERE id = $1`, [old.id, old.side]);
    old.raw_tx = raw0;
    await db.query(`UPDATE meme_budget_trades SET raw_tx = $2, noop_tx = NULL, noop_raw = NULL WHERE id = $1`, [old.id, raw0]);
    // The executor's key can't sign for now (KMS down): not final. Kept as sent, its nonce not left a gap, and the
    // no-op signed and sent at the next pass once it can.
    await db.query(`UPDATE meme_budget_trades SET state = 'sent', error = NULL, created_at = now() - interval '31 minutes' WHERE id = $1`, [old.id]);
    sentBefore = chain.sent.length;
    signDown = true;
    try { await budgets.confirmTrades(); } finally { signDown = false; }
    assert.equal(chain.sent.length, sentBefore, 'nothing signed while KMS is down');
    tr = await row();
    assert.ok(tr.state === 'sent' && !tr.noop_tx, 'kept for the next pass, not failed');
    assert.equal((await db.query(`SELECT noop_due FROM meme_budget_trades WHERE id = $1`, [old.id])).rows[0].noop_due, true, 'the no-op kept as decided');
    await budgets.confirmTrades();
    assert.equal(chain.sent.length, sentBefore + 1);
    isNoOp(chain.sent.at(-1).raw, 'the no-op once the key can sign');
    await db.query(`UPDATE meme_budget_trades SET noop_tx = NULL, noop_raw = NULL, noop_due = false WHERE id = $1`, [old.id]);
    // A receipt that can't be read decides nothing: kept as sent, even past 30 minutes.
    await db.query(`UPDATE meme_budget_trades SET state = 'sent', error = NULL, public_retry = false WHERE id = $1`, [old.id]);
    const base = plainProvider;
    budgets._setProvider(name => { const q = Object.create(base(name)); q.getTransactionReceipt = async () => { throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED' }); }; return q; });
    try { await budgets.confirmTrades(); } finally { budgets._setProvider(base); }
    assert.equal((await row()).state, 'sent', 'an unreadable receipt isn\'t "not seen"');
    // Never sent the usual way, and the pass is late: one attempt first, however late.
    await db.query(`UPDATE meme_budget_trades SET state = 'sent', public_at = NULL, public_retry = false, created_at = now() - interval '31 minutes' WHERE id = $1`, [old.id]);
    chain.broadcastError = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED' });
    try { await budgets.confirmTrades(); } finally { delete chain.broadcastError; }
    tr = await row();
    assert.ok(tr.state === 'sent' && tr.public_at && !tr.public_retry, 'however late the pass, one attempt the usual way first, and no retry after it');
    sentBefore = chain.sent.length;
    await budgets.confirmTrades();
    assert.equal(chain.sent.length, sentBefore + 1);
    isNoOp(chain.sent.at(-1).raw, 'not sent again past 30 minutes: a no-op at its nonce');
    assert.equal((await row()).state, 'sent', 'an outage doesn\'t fail it while its nonce may be unused');
    await db.query(`UPDATE meme_budget_trades SET tx_hash = $2, created_at = $3, sent_via = $4, public_at = $5, error = 'test: out of the way' WHERE id = $1`, [old.id, old.tx_hash, old.created_at, old.sent_via, old.public_at]);
    // The relays turned off (the usual way only), with a trade sent privately before still out at a later nonce (or
    // its no-op): the next trade's nonce still comes after it, though the node's own pending count can't see it.
    {
      env.memePrivateSend = {};
      await db.query(
        `INSERT INTO meme_budget_trades (budget_id, chain, side, token, venue, amount_in, min_out, reason, tx_hash, state, sent_via, nonce, raw_tx, error)
         SELECT budget_id, chain, side, token, venue, amount_in, min_out, reason, '0x' || repeat('5a', 32), 'sent', 'private', $2, raw_tx, 'test: out of the way' FROM meme_budget_trades WHERE id = $1`, [old.id, pending + 60]);
      pending++;
      const sentNow = chain.sent.length;
      const r = await budgets.fireCopy(await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'ea'.repeat(32), { notAfter: Date.now() / 1000 + 60 }));
      assert.equal(chain.sent.length, sentNow + 1, `sent the usual way: ${JSON.stringify(r)}`);
      assert.equal(Number(ethers.Transaction.from(chain.sent.at(-1).raw).nonce), pending + 60, 'after the private trade still out there (the node counts less)');
      await db.query(`UPDATE meme_budget_trades SET error = 'test: out of the way' WHERE id = (SELECT max(id) FROM meme_budget_trades)`);
      await db.query(`UPDATE meme_budget_trades SET state = 'failed' WHERE error = 'test: out of the way'`);
      // One recorded to be sent the usual way but never broadcast (its sender stopped): its nonce is left to the next
      // trade, which the node counts as free, rather than held as a gap.
      const free = Number(ethers.Transaction.from(chain.sent.at(-1).raw).nonce) + 1; // what the node counts now
      await db.query(
        `INSERT INTO meme_budget_trades (budget_id, chain, side, token, venue, amount_in, min_out, reason, tx_hash, state, sent_via, nonce, raw_tx, error)
         SELECT budget_id, chain, side, token, venue, amount_in, min_out, reason, '0x' || repeat('5b', 32), 'sent', 'public', $2, raw_tx, 'test: out of the way' FROM meme_budget_trades WHERE id = $1`, [old.id, free]);
      budgets._setProvider(name => { const q = Object.create(plainProvider(name)); q.getTransactionCount = async () => free; return q; });
      let r2;
      try { r2 = await budgets.fireCopy(await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'eb'.repeat(32), { notAfter: Date.now() / 1000 + 60 })); }
      finally { pending = free + 1; budgets._setProvider(name => { const q = Object.create(plainProvider(name)); q.getTransactionCount = async () => pending; return q; }); }
      assert.equal(chain.sent.length, sentNow + 2, `sent: ${JSON.stringify(r2)}`);
      assert.equal(Number(ethers.Transaction.from(chain.sent.at(-1).raw).nonce), free, 'at the nonce the node counts as free');
      {
        const m = (await db.query(`SELECT public_at, public_retry FROM meme_budget_trades WHERE id = (SELECT max(id) FROM meme_budget_trades)`)).rows[0];
        assert.ok(m.public_at && !m.public_retry, 'marked as sent the usual way before it was, and its outcome recorded after');
      }
      await db.query(`UPDATE meme_budget_trades SET error = 'test: out of the way' WHERE id = (SELECT max(id) FROM meme_budget_trades)`);
      await db.query(`UPDATE meme_budget_trades SET state = 'failed' WHERE error = 'test: out of the way'`);
      // One sent the usual way that the node holds behind a gap (queued, so not in its pending count): its nonce is
      // kept, and the next trade comes after it.
      const queued = pending + 5;
      await db.query(
        `INSERT INTO meme_budget_trades (budget_id, chain, side, token, venue, amount_in, min_out, reason, tx_hash, state, sent_via, nonce, raw_tx, public_at, error)
         SELECT budget_id, chain, side, token, venue, amount_in, min_out, reason, '0x' || repeat('5c', 32), 'sent', 'public', $2, raw_tx, now(), 'test: out of the way' FROM meme_budget_trades WHERE id = $1`, [old.id, queued]);
      const r3 = await budgets.fireCopy(await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'ec'.repeat(32), { notAfter: Date.now() / 1000 + 60 }));
      assert.equal(chain.sent.length, sentNow + 3, `sent: ${JSON.stringify(r3)}`);
      assert.equal(Number(ethers.Transaction.from(chain.sent.at(-1).raw).nonce), queued + 1, 'after the one the node holds behind a gap');
      pending = queued + 2;
      const r3id = (await db.query(`SELECT max(id) AS id FROM meme_budget_trades`)).rows[0].id;
      await db.query(`UPDATE meme_budget_trades SET error = 'test: out of the way' WHERE id = (SELECT max(id) FROM meme_budget_trades)`);
      await db.query(`UPDATE meme_budget_trades SET state = 'failed' WHERE error = 'test: out of the way'`);
      // One sent the usual way whose send was cut short (the RPC unreachable, or the worker stopped after marking it):
      // kept, due a retry, and sent by the confirmation pass; past its deadline, a buy gets a no-op at its nonce instead.
      chain.broadcastError = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED' });
      let r4;
      try { r4 = await budgets.fireCopy(await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'ed'.repeat(32), { notAfter: Date.now() / 1000 + 60 })); } finally { delete chain.broadcastError; }
      const cut = (await db.query(`SELECT * FROM meme_budget_trades WHERE id = (SELECT max(id) FROM meme_budget_trades)`)).rows[0];
      assert.ok(cut.state === 'sent' && cut.sent_via === 'public' && cut.public_at && cut.public_retry, `kept, due a retry: ${JSON.stringify(r4)}`);
      pending = Number(cut.nonce) + 1;
      await db.query(`UPDATE meme_budget_trades SET created_at = now() - interval '1 minute' WHERE id = $1`, [cut.id]);
      let mark = chain.sent.length;
      await budgets.confirmTrades();
      assert.ok(chain.sent.slice(mark).some(x => x.raw === cut.raw_tx), 'sent by the confirmation pass');
      assert.equal((await db.query(`SELECT public_retry FROM meme_budget_trades WHERE id = $1`, [cut.id])).rows[0].public_retry, false, 'and its outcome recorded');
      await db.query(`UPDATE meme_budget_trades SET public_retry = true, not_after = now() - interval '1 second' WHERE id = $1`, [cut.id]);
      mark = chain.sent.length;
      await budgets.confirmTrades();
      let nr = (await db.query(`SELECT state, noop_tx, noop_raw FROM meme_budget_trades WHERE id = $1`, [cut.id])).rows[0];
      assert.ok(!chain.sent.slice(mark).some(x => x.raw === cut.raw_tx), 'the buy isn\'t sent past its deadline');
      assert.ok(nr.state === 'sent' && nr.noop_tx && chain.sent.slice(mark).some(x => x.raw === nr.noop_raw), 'a no-op at its nonce in its place');
      {
        const n = ethers.Transaction.from(nr.noop_raw), o = ethers.Transaction.from(cut.raw_tx);
        assert.ok(n.to.toLowerCase() === o.from.toLowerCase() && n.value === 0n && n.data === '0x' && n.nonce === o.nonce, 'a transfer to itself at the trade\'s nonce');
      }
      await db.query(`UPDATE meme_budget_trades SET state = 'failed', error = 'test: out of the way' WHERE id = $1`, [cut.id]);
      // One sent the usual way and not seen in 30 minutes may be held behind a gap: a no-op at its nonce, not failed.
      await db.query(
        `INSERT INTO meme_budget_trades (budget_id, chain, side, token, venue, amount_in, min_out, reason, tx_hash, state, sent_via, nonce, raw_tx, public_at, created_at, error)
         SELECT budget_id, chain, side, token, venue, amount_in, min_out, reason, '0x' || repeat('5d', 32), 'sent', 'public', nonce, raw_tx, now(), now() - interval '31 minutes', 'test: out of the way' FROM meme_budget_trades WHERE id = $1`, [r3id]);
      await budgets.confirmTrades();
      nr = (await db.query(`SELECT state, noop_tx FROM meme_budget_trades WHERE tx_hash = $1`, ['0x' + '5d'.repeat(32)])).rows[0];
      assert.ok(nr.state === 'sent' && nr.noop_tx, `kept, with a no-op at its nonce: ${JSON.stringify(nr)}`);
      await db.query(`UPDATE meme_budget_trades SET state = 'failed' WHERE error = 'test: out of the way'`);
    }
  } finally {
    env.memePrivateSend = {};
    privateSend._setTransport(async () => { throw new Error('no relay in this test'); });
    budgets._setProvider(plainProvider);
  }
  // (The position as it was, for what follows.)
  await db.query(`DELETE FROM meme_budget_positions WHERE id = $1`, [pos.id]);
  await db.query(`INSERT INTO meme_budget_positions SELECT * FROM json_populate_record(NULL::meme_budget_positions, $1)`, [JSON.stringify(posBeforeRelay)]);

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
  // The position keeps the copied buy, so a later sale by its wallet is found on every pass, even if the moment it was
  // recorded was missed (a restart between the buy's commit and its check, say): not the earlier sale, the later one.
  assert.equal((await db.query('SELECT copied_tx FROM meme_budget_positions WHERE id = $1', [pos.id])).rows[0].copied_tx, '0x' + 'c7'.repeat(32));
  assert.equal(await budgets.missedSales(), 0, 'not the earlier sale');
  await tradeRow('0x' + 'cb'.repeat(32), 'sell', 921);
  assert.equal(await budgets.missedSales(), 1, 'a later one');
  const swept = (await db.query('SELECT sell_requested, next_attempt_at FROM meme_budget_positions WHERE id = $1', [pos.id])).rows[0];
  assert.match(swept.sell_requested || '', /sold/, 'requested');
  assert.equal(swept.next_attempt_at, null, 'to be tried now');
  assert.equal(await budgets.missedSales(), 0, 'once');
  await db.query(`UPDATE meme_budget_positions SET sell_requested = NULL WHERE id = $1`, [pos.id]);
  assert.equal(Number((await db.query('SELECT copied_block FROM meme_budget_positions WHERE id = $1', [pos.id])).rows[0].copied_block), 920, 'the copied buy\'s block, kept');
  // A newer copy recorded on the position between the sweep's read and its write is judged by its own buy: the sale in
  // block 921 came before it, so it isn't sold for that.
  await tradeRow('0x' + 'cf'.repeat(32), 'buy', 950);
  const qSweep = db.query;
  let raced = 0, sweptRaced;
  db.query = async (sql, params) => {
    if (!raced && /^\s*UPDATE meme_budget_positions p?\s*SET sell_requested/.test(typeof sql === 'string' ? sql : '')) {
      raced++;
      await qSweep.call(db, `UPDATE meme_budget_positions SET copied_tx = $2, copied_block = 950 WHERE id = $1`, [pos.id, '0x' + 'cf'.repeat(32)]);
    }
    return qSweep.call(db, sql, params);
  };
  try { sweptRaced = await budgets.missedSales(); } finally { db.query = qSweep; }
  assert.ok(raced, 'the newer copy came in before the sweep wrote');
  assert.equal(sweptRaced, 0, 'not sold for a sale before its buy');
  assert.equal((await db.query('SELECT sell_requested FROM meme_budget_positions WHERE id = $1', [pos.id])).rows[0].sell_requested, null);
  await db.query(`UPDATE meme_budget_positions SET copied_tx = $2, copied_block = 920 WHERE id = $1`, [pos.id, '0x' + 'c7'.repeat(32)]);
  // The copied buy's own record goes after 35 days (retention), and the copy can be open longer: its later sale is still
  // found, by the block kept with the position.
  await db.query(`DELETE FROM wallet_trades WHERE chain = 'bsc' AND tx_hash = $1`, ['0x' + 'c7'.repeat(32)]);
  assert.equal(await budgets.missedSales(), 1, 'found without the buy\'s own record');
  await db.query(`UPDATE meme_budget_positions SET sell_requested = NULL WHERE id = $1`, [pos.id]);
  // Another followed wallet's buy, copied into the same position, doesn't drop a sale already requested for the first.
  const OTHER = '0x' + 'cd'.repeat(20);
  await db.query(`INSERT INTO followed_wallets (account_id, address, family, auto_copy) VALUES ($1, $2, 'evm', true)`, [acct, OTHER]);
  const posBeforeOther = (await db.query('SELECT * FROM meme_budget_positions WHERE id = $1', [pos.id])).rows[0];
  await db.query(`UPDATE meme_budget_positions SET sell_requested = 'the wallet it copied (0xcccc…cccc) sold' WHERE id = $1`, [pos.id]);
  const otherSig = await budgets.onFollowedBuy('bsc', OTHER, FOUR, '0x' + 'd1'.repeat(32));
  await db.query(`INSERT INTO wallet_trades (chain, wallet, tx_hash, block, side, token) VALUES ('bsc', $1, $2, 960, 'buy', $3)`, [OTHER, '0x' + 'd1'.repeat(32), FOUR]);
  const otherR = await budgets.fireCopy(otherSig);
  assert.equal(otherR.sent, 1, JSON.stringify(otherR));
  const afterOther = (await db.query('SELECT copy_wallet, sell_requested FROM meme_budget_positions WHERE id = $1', [pos.id])).rows[0];
  assert.equal(afterOther.copy_wallet, OTHER);
  assert.equal(afterOther.sell_requested, 'the wallet it copied (0xcccc…cccc) sold', 'the first wallet\'s sale still requested');
  await db.query(`DELETE FROM followed_wallets WHERE address = $1`, [OTHER]);
  await db.query(`DELETE FROM meme_budget_positions WHERE id = $1`, [pos.id]);
  await db.query(`INSERT INTO meme_budget_positions SELECT * FROM json_populate_record(NULL::meme_budget_positions, $1)`, [JSON.stringify(posBeforeOther)]);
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
  // The wallet sells after the signal's first check and before a budget's buy (while the sender's lock was awaited,
  // or an earlier budget's buy was sent): checked again before each budget's buy, so nothing is bought.
  const waited = await budgets.onFollowedBuy('bsc', FOLLOWED, FOUR, '0x' + 'cc'.repeat(32));
  await tradeRow('0x' + 'cc'.repeat(32), 'buy', 940);
  const qBefore = db.query, sentBeforeWait = chain.sent.length;
  let checks = 0;
  db.query = async (sql, params) => {
    const r = await qBefore.call(db, sql, params);
    if (/ AS sold$/.test(typeof sql === 'string' ? sql : '') && ++checks === 1) await qBefore.call(db, `INSERT INTO wallet_trades (chain, wallet, tx_hash, block, side, token) VALUES ($1, $2, $3, 941, 'sell', $4)`, ['bsc', FOLLOWED, '0x' + 'cd'.repeat(32), FOUR]);
    return r;
  };
  let waitedR;
  try { waitedR = await budgets.fireCopy(waited); } finally { db.query = qBefore; }
  assert.ok(checks >= 2, `checked again: ${JSON.stringify(waitedR)}`);
  assert.match(waitedR.results?.[0]?.skipped || '', /has sold the coin since/, JSON.stringify(waitedR));
  assert.equal(waitedR.sent, 0);
  assert.equal(chain.sent.length, sentBeforeWait, 'nothing sent');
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
  // A full batch of older positions, due, on a contract that's no longer configured (an earlier deployment): they
  // can't keep this one's sale waiting.
  const bcols = 'account_id, chain, owner, executor, quote, quote_symbol, kind, per_trade, period_max, period_secs, max_buys, total_max, max_mcap, max_loss_bps, valid_until';
  const { rows: [oldDeploy] } = await db.query(`INSERT INTO meme_budgets (contract, ${bcols}) SELECT $2, ${bcols} FROM meme_budgets WHERE id = $1 RETURNING id`, [pos.budget_id, '0x' + 'e7'.repeat(20)]);
  await db.query(`INSERT INTO meme_budget_positions (budget_id, account_id, chain, owner, token, venue, quote, cost, amount, opened_at)
    SELECT $2, account_id, chain, owner, '0x' || lpad(to_hex(n), 40, '0'), venue, quote, cost, amount, opened_at - n * interval '1 minute'
      FROM meme_budget_positions, generate_series(1, 20) n WHERE id = $1`, [pos.id, oldDeploy.id]);
  assert.equal(await budgets.exits(budgets.config()), 1);
  await db.query('DELETE FROM meme_budgets WHERE id = $1', [oldDeploy.id]);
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
  // A graduation every budget skipped is shown as skipped, with why, never as "Bought at graduation" (sniped).
  const GRAD2 = '0x' + '8b'.repeat(20);
  await db.query(`INSERT INTO meme_snipe_candidates (chain, token, symbol, launchpad, state, checks, checked_at, graduated_at) VALUES ('bsc', $1, 'GRAD2', 'fourmeme', 'passed', '[]', now(), now())`, [GRAD2]);
  pads.set(GRAD2, 'graduated');
  chain.hold(GRAD2, '0x' + '0'.repeat(40), 0n);
  chain.pairs.set(`${GRAD2}:${WBNB}`, { pair: '0x' + '9b'.repeat(20), coinReserve: 200_000_000n * E18, quoteReserve: 18n * E18 });
  chain.setBudget('bsc', 8n, { ...openedS, owner: ethers.ZeroAddress });
  const none = await budgets.fire('bsc', GRAD2);
  chain.setBudget('bsc', 8n, openedS);
  assert.equal(none.sent, 0, JSON.stringify(none));
  const { rows: [skipped] } = await db.query('SELECT state, reason FROM meme_snipe_candidates WHERE token = $1', [GRAD2]);
  assert.deepEqual([skipped.state, skipped.reason], ['skipped', 'No budget bought it.']);
  // Each budget's own reason is its owner's: the public feed says only that no budget bought it (#251 review).
  // A read that fails before any buy is tried (here the coin's supply): the graduation is taken again, not lost.
  const GRAD3 = '0x' + '8c'.repeat(20);
  await db.query(`INSERT INTO meme_snipe_candidates (chain, token, symbol, launchpad, state, checks, checked_at, graduated_at) VALUES ('bsc', $1, 'GRAD3', 'fourmeme', 'passed', '[]', now(), now())`, [GRAD3]);
  pads.set(GRAD3, 'graduated');
  chain.pairs.set(`${GRAD3}:${WBNB}`, { pair: '0x' + '9c'.repeat(20), coinReserve: 200_000_000n * E18, quoteReserve: 18n * E18 });
  await assert.rejects(budgets.fire('bsc', GRAD3));
  const { rows: [again] } = await db.query('SELECT state, fired_at FROM meme_snipe_candidates WHERE token = $1', [GRAD3]);
  assert.deepEqual([again.state, again.fired_at], ['passed', null], 'released for the next pass');
  // Every budget's read refused by a provider's limit (a refusal before the call is made, the node healthy): taken again
  // at the next pass, not marked skipped (#251 review). A budget's own reason, as GRAD2's above, is still a skip.
  const GRAD4 = '0x' + '8d'.repeat(20);
  await db.query(`INSERT INTO meme_snipe_candidates (chain, token, symbol, launchpad, state, checks, checked_at, graduated_at) VALUES ('bsc', $1, 'GRAD4', 'fourmeme', 'passed', '[]', now(), now())`, [GRAD4]);
  pads.set(GRAD4, 'graduated');
  chain.hold(GRAD4, '0x' + '0'.repeat(40), 0n);
  chain.pairs.set(`${GRAD4}:${WBNB}`, { pair: '0x' + '9d'.repeat(20), coinReserve: 200_000_000n * E18, quoteReserve: 18n * E18 });
  const { ProviderLimitError } = require('../src/providers/usage');
  const sentAtGrad4 = chain.sent.length;
  budgets._setProvider(name => {
    const real = chain.provider({ bsc: 56, base: 8453 }[name]);
    return { ...real, call: async c => {
      if (String(c.to).toLowerCase() === CONTRACT.bsc.toLowerCase() && tx.BUDGETS.parseTransaction({ data: c.data })?.name === 'budgets') throw new ProviderLimitError('rpc:bsc-test');
      return real.call(c);
    } };
  });
  let limitedFire;
  try { limitedFire = await budgets.fire('bsc', GRAD4); } finally { budgets._setProvider(name => chain.provider({ bsc: 56, base: 8453 }[name])); }
  assert.equal(limitedFire.sent, 0, JSON.stringify(limitedFire));
  assert.ok(limitedFire.results.some(x => x.limited), JSON.stringify(limitedFire.results));
  assert.equal(chain.sent.length, sentAtGrad4, 'nothing sent');
  const { rows: [retake] } = await db.query('SELECT state, fired_at FROM meme_snipe_candidates WHERE token = $1', [GRAD4]);
  assert.deepEqual([retake.state, retake.fired_at], ['passed', null], 'taken again at the next pass, not skipped');
  await db.query(`UPDATE meme_snipe_candidates SET state = 'skipped', reason = 'test: done' WHERE token = $1`, [GRAD4]);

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
