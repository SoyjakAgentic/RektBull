/**
 * The wallet tracker: buys and sells told apart from transfers in a block's
 * Transfer logs (no network), then, against a real Postgres, following
 * wallets within the 25-wallet limit, and one read of a chain with
 * every provider a stand-in: the trade recorded once, an alert for each
 * follower with its checks and a ready buy, and where the chain was read up to.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const T = n => '0x' + n.toString(16).padStart(40, '0');
const W = T(0xaa01), OTHER = T(0xbb02), POOL = T(0xcc03), ROUTER = T(0xdd04), MEME = T(0xee05), LP = T(0xee06), NFT = T(0xee07);
const WETH = '0x4200000000000000000000000000000000000006', USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const TRANSFER = ethers.id('Transfer(address,address,uint256)');
const pad = a => '0x' + a.slice(2).padStart(64, '0');
let idx = 0;
const log = (tx, token, from, to, amount, block = 100) => ({ address: token, transactionHash: tx, logIndex: '0x' + (idx++).toString(16), blockNumber: '0x' + block.toString(16), topics: [TRANSFER, pad(from), pad(to)], data: ethers.toBeHex(amount, 32) });
const H = n => '0x' + n.toString(16).padStart(64, '0');

test('wallet tracker: buys and sells, not transfers, from Transfer logs', async () => {
  require('../src/config/env').databaseUrl = '';
  const { tradesIn } = require('../src/services/walletTracker');
  const ZERO = T(0), AAVE = T(0xa0a0), VAULT = T(0xa1a1), WITHDRAWAL = ethers.id('Withdrawal(address,uint256)');
  const txs = {
    [H(2)]: { from: W, to: ROUTER, value: '0x6f05b59d3b20000' }, // 0.5 ETH
    [H(3)]: { from: OTHER, to: MEME, value: '0x0' }, // someone sent it the token (a call to the token's own transfer)
    [H(4)]: { from: W, to: ROUTER, value: '0x0' }, // a claim
  };
  const receipts = {
    // Swaps: W sent them, as their receipts show (trade service second audit, TS-1).
    [H(1)]: { from: W, to: ROUTER, logs: [] }, [H(7)]: { from: W, to: ROUTER, logs: [] },
    [H(8)]: { from: W, to: ROUTER, logs: [] }, [H(9)]: { from: W, to: ROUTER, logs: [] },
    // Sold for ETH: the router unwrapped 0.3 WETH for it.
    [H(5)]: { from: W, to: ROUTER, logs: [{ address: WETH, topics: [WITHDRAWAL, pad(ROUTER)], data: ethers.toBeHex(3n * 10n ** 17n, 32) }] },
    [H(6)]: { from: W, to: MEME, logs: [] }, // the token's own transfer
    [H(11)]: { from: W, to: MEME, logs: [] },
    [H(12)]: { from: W, to: VAULT, logs: [] }, // a deposit into a contract: nothing came back
  };
  const asked = [];
  const txOf = async h => { asked.push(h); return txs[h] || null; };
  const receiptOf = async h => { asked.push(h); return receipts[h] || null; };
  const logs = [
    log(H(1), USDC, W, POOL, 100_000000n), log(H(1), MEME, POOL, W, 5000n * 10n ** 18n), // swap: USDC for MEME
    log(H(2), MEME, POOL, W, 7n), // bought with ETH
    log(H(3), MEME, OTHER, W, 9n), // sent to it by someone else
    log(H(4), MEME, ROUTER, W, 9n), // claimed, nothing paid
    log(H(5), MEME, W, POOL, 3n), // sold for ETH
    log(H(6), MEME, W, OTHER, 4n), // a plain transfer
    log(H(7), MEME, W, POOL, 8n), log(H(7), WETH, POOL, W, 2n * 10n ** 17n), // sold for WETH
    log(H(8), LP, W, LP, 1n), log(H(8), MEME, LP, W, 5n), log(H(8), WETH, LP, W, 5n), // liquidity removed
    log(H(9), USDC, W, POOL, 10n), log(H(9), WETH, POOL, W, 1n), // USDC to WETH: nothing traded
    { ...log(H(10), NFT, POOL, W, 0n), topics: [TRANSFER, pad(POOL), pad(W), pad(T(1))], data: '0x' }, // an NFT
    log(H(11), MEME, W, OTHER, 4n), // W sends to OTHER, both followed: neither a sale nor a buy
    log(H(12), MEME, W, VAULT, 6n), // deposited, nothing back
    log(H(13), T(0xde01), W, ZERO, 50n), log(H(13), MEME, W, AAVE, 50n), // a loan repaid: its debt token burnt
    log(H(14), MEME, W, VAULT, 10n), log(H(14), T(0xde02), ZERO, W, 10n), // vault shares minted for it
  ];
  const got = await tradesIn('base', logs, new Set([W, OTHER]), txOf, receiptOf);
  const brief = got.map(t => [t.tx, t.wallet, t.side, t.token, t.amount, t.other.native ? `native:${t.other.amount}` : `${t.other.token}:${t.other.amount}`]);
  assert.deepEqual(brief, [
    [H(1), W, 'buy', MEME, 5000n * 10n ** 18n, `${USDC}:100000000`],
    [H(2), W, 'buy', MEME, 7n, 'native:500000000000000000'],
    [H(5), W, 'sell', MEME, 3n, 'native:300000000000000000'],
    [H(7), W, 'sell', MEME, 8n, `${WETH}:200000000000000000`],
  ]);

  // four.meme: a curve sale pays BNB out from its own contract, with no WBNB unwrapped.
  const bsc = await tradesIn('bsc', [log(H(20), MEME, W, '0x5c952063c7fc8610ffdb798152d69f0b9550762b', 9n)], new Set([W]), txOf,
    async () => ({ from: W, to: '0x5c952063c7fc8610ffdb798152d69f0b9550762b', logs: [{ address: '0x5c952063c7fc8610ffdb798152d69f0b9550762b', topics: [ethers.id('x')], data: '0x' }] }));
  assert.deepEqual(bsc.map(t => [t.side, t.other.native, t.other.amount]), [['sell', true, null]]);
  assert.ok(asked.includes(H(1)) && asked.includes(H(7)), 'a swap counts only once the wallet is shown to have sent it (TS-1)');
  // A swap's receipt that can't be read: the read fails (its cursor stays, the block is read again), never a sale
  // dropped (#272 review).
  const swap = [log(H(30), MEME, W, POOL, 8n), log(H(30), WETH, POOL, W, 1n)];
  await assert.rejects(tradesIn('base', swap, new Set([W]), txOf, async () => null), /couldn't be read yet/);
  await assert.rejects(tradesIn('base', swap, new Set([W]), txOf, async () => { throw new Error('node down'); }), /node down/);
  // Sent by someone else: not W's sale.
  assert.deepEqual(await tradesIn('base', swap, new Set([W]), txOf, async () => ({ from: OTHER, to: ROUTER, logs: [] })), []);
});

const DB = process.env.TEST_DATABASE_URL;
test('wallet tracker: follow, read a chain, alert each follower once', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  Object.assign(process.env, { DATABASE_URL: DB, JWT_SECRET: 'test-secret', PUBLIC_URL: 'https://rektbull.test' });
  for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());

  const wt = require('../src/services/walletTracker');
  const { rows: [a] } = await db.query(`INSERT INTO accounts (wallet) VALUES ('0x${'ab'.repeat(20)}') RETURNING id`);
  const { rows: [b] } = await db.query(`INSERT INTO accounts (wallet) VALUES ('0x${'cd'.repeat(20)}') RETURNING id`);
  const { rows: [c] } = await db.query(`INSERT INTO accounts (wallet) VALUES ('0x${'ef'.repeat(20)}') RETURNING id`);

  // Following: addresses checked; Solana recognised, and refused while the Solana stream isn't set up; up to 25, free.
  await assert.rejects(wt.follow(a.id, { address: 'nope' }), /isn't a wallet address/);
  await assert.rejects(wt.follow(a.id, { address: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU' }), /needs RektBull's Solana stream, which isn't switched on here yet/);
  let l = await wt.follow(a.id, { address: W.toUpperCase().replace('0X', '0x'), label: 'Smart money' });
  assert.deepEqual(l.wallets.map(w => [w.address, w.label]), [[W, 'Smart money']]);
  for (let i = 1; i < 5; i++) await wt.follow(a.id, { address: T(0x5000 + i) });
  await wt.follow(a.id, { address: W }); // following again: no new row, the name kept
  assert.equal((await wt.list(a.id)).wallets.length, 5);
  const extra = Array.from({ length: 20 }, (_, k) => T(0x6000 + k));
  for (const address of extra) l = await wt.follow(a.id, { address });
  assert.deepEqual([l.wallets.length, l.limit, l.safety_pro], [25, 25, undefined], 'one limit for everyone');
  await assert.rejects(wt.follow(a.id, { address: T(0x7000) }), err => err.status === 409 && /up to 25 wallets; stop following one first/.test(err.message));
  for (const address of extra) l = await wt.unfollow(a.id, l.wallets.find(w => w.address === address).id);
  assert.equal(l.wallets.length, 5);
  await assert.rejects(wt.unfollow(b.id, l.wallets[0].id), /not found/, 'only your own');
  await wt.follow(b.id, { address: W });
  await wt.follow(c.id, { address: W });
  await db.query(`INSERT INTO agent_settings (account_id, agent, enabled) VALUES ($1, 'wallet_tracker', false)`, [c.id]); // c switched its alerts off

  // The providers, as stand-ins.
  const rpc = require('../src/providers/rpc');
  const realRpc = rpc.evmRpc, realLogs = rpc.evmTopicLogs;
  let head = 1000;
  const logsAsked = [];
  let blockLogs = [];
  const stale = {}; // block -> its time, for a block older than the stand-in node's pace says
  const ERC20 = new ethers.Interface(['function symbol() view returns (string)', 'function decimals() view returns (uint8)']);
  rpc.evmRpc = async (chain, method, params) => {
    if (method === 'eth_blockNumber') return '0x' + (chain === 'base' ? head : 50).toString(16);
    if (method === 'eth_getTransactionByHash') return { from: W, to: ROUTER, value: '0x6f05b59d3b20000' };
    if (method === 'eth_getTransactionReceipt') return { from: W, to: ROUTER, logs: [] };
    // A block every 2 seconds, the newest one now (unless a block's time is set: stale[n]).
    if (method === 'eth_getBlockByNumber') return { timestamp: '0x' + (stale[Number(params[0])] ?? (Math.floor(Date.now() / 1000) - (head - Number(params[0])) * 2)).toString(16) };
    if (method === 'eth_call') {
      const sel = params[0].data.slice(0, 10);
      if (sel === ERC20.getFunction('symbol').selector) return ERC20.encodeFunctionResult('symbol', [params[0].to === MEME ? 'MEME' : 'X']);
      return ERC20.encodeFunctionResult('decimals', [18]);
    }
    throw new Error(`unexpected ${method}`);
  };
  rpc.evmTopicLogs = async (chain, filter) => {
    logsAsked.push({ chain, from: Number(filter.fromBlock), to: Number(filter.toBlock), wallets: filter.topics[1] || filter.topics[2] });
    if (chain !== 'base') return [];
    const dir = filter.topics[1] ? 1 : 2;
    return blockLogs.filter(x => filter.topics[dir].includes(x.topics[dir]));
  };
  require('../src/providers/prices').usdPrices = async ids => Object.fromEntries(ids.filter(id => id.endsWith(WETH)).map(id => [id, 3000]));
  require('../src/services/tokenRisk').scanToken = async () => ({ verdict: 'high', flags: [{ severity: 'high', title: 'Its owner can change the tax', source: 'Verified source on Basescan' }] });
  require('../src/services/launches').forTrade = async () => ({ young: true, risk: 'ok', detail: 'no bundle found among the first buyers' });
  t.after(() => { rpc.evmRpc = realRpc; rpc.evmTopicLogs = realLogs; });

  // b puts a copy button on W's buys: $25, a stop-loss at down 30% that also sells when W sells, a take-profit at up 100%.
  const bw = (await wt.list(b.id)).wallets[0];
  await assert.rejects(wt.setCopy(b.id, bw.id, { usd: 2, stop_pct: 30 }), /must be \$5 to \$10,000/);
  await assert.rejects(wt.setCopy(b.id, bw.id, { usd: 25 }), /Every copy carries a stop-loss/);
  await assert.rejects(wt.setCopy(a.id, bw.id, { usd: 25, stop_pct: 30 }), /not found/, 'only your own');
  const withCopy = await wt.setCopy(b.id, bw.id, { usd: 25, stop_pct: 30, take_pct: 100 });
  assert.deepEqual(withCopy.wallets[0].copy, { usd: 25, stop_pct: 30, take_pct: 100, sell_with: true });
  assert.equal(await wt.followed(b.id, W.toUpperCase().replace('0X', '0x')), W);
  assert.equal(await wt.followed(b.id, T(0x7777)), null);
  // Its sales fire the copies' stop-losses (the order services, stood in for here), alerted or not.
  const copySales = [];
  require('../src/trade/memeOrders').copySellSignal = async (...args) => { copySales.push(args); return 1; };

  // The first read starts at the newest block; nothing there yet.
  let r = await wt.tick();
  assert.deepEqual(r.find(x => x.chain === 'base'), { chain: 'base', blocks: 1, trades: 0 });
  assert.equal(new Set(logsAsked[0].wallets).size, 5, 'every followed wallet with alerts on, in one call (c\'s is the same as a\'s)');

  // Two blocks later W buys MEME with ETH.
  head = 1002;
  blockLogs = [log(H(42), MEME, POOL, W, 1234567n * 10n ** 18n, 1002)];
  logsAsked.length = 0;
  r = await wt.tick();
  assert.deepEqual(r.find(x => x.chain === 'base'), { chain: 'base', blocks: 2, trades: 1 });
  assert.deepEqual([logsAsked[0].from, logsAsked[0].to], [1001, 1002], 'only the blocks since the last read');
  const { rows: trades } = await db.query('SELECT * FROM wallet_trades');
  assert.equal(trades.length, 1);
  assert.deepEqual([trades[0].side, trades[0].token, trades[0].symbol, Number(trades[0].amount), Number(trades[0].usd)], ['buy', MEME, 'MEME', 1234567, 1500]);

  const { rows: alerts } = await db.query('SELECT * FROM monitor_alerts ORDER BY account_id');
  assert.deepEqual(alerts.map(x => String(x.account_id)), [String(a.id), String(b.id)], 'one for each follower with alerts on; none for c');
  const al = alerts[0];
  assert.equal(al.kind, 'wallet_trade');
  assert.equal(al.title, 'Smart money bought MEME on Base');
  assert.equal(al.severity, 'medium');
  assert.equal(al.detail.link, `/trade?chain=base&token=${MEME}&side=buy#trade-card`);
  assert.equal(al.detail.tx_url, `https://basescan.org/tx/${H(42)}`);
  assert.deepEqual(al.detail.reasons.map(x => x.text), [
    'Smart money bought 1.23M MEME for 0.5 ETH (about $1,500)',
    'RektBull\'s token check: high. Its owner can change the tax',
    'Bundle check (a token under a week old): no bundle found among the first buyers',
  ]);
  assert.match(al.detail.reasons[0].source, /read from the chain/);
  assert.equal(alerts[1].title, `${W.slice(0, 6)}…${W.slice(-4)} bought MEME on Base: copy it for $25?`, 'b gave it no name, and has a copy button');
  // b's copy: the Trade desk prefilled with b's settings, for b's own wallet to sign.
  const copyUrl = new URL(alerts[1].detail.link, 'https://x');
  assert.equal(copyUrl.pathname, '/trade');
  assert.deepEqual(Object.fromEntries(copyUrl.searchParams), { chain: 'base', token: MEME, side: 'buy', amount: '25', copy: W, stop: '30', sell_with: '1', take: '100' });
  assert.deepEqual(alerts[1].detail.copy, { usd: 25, stop_pct: 30, take_pct: 100, sell_with: true });
  assert.equal(require('../src/alerts/format').message(alerts[1]).action, 'Copy it ($25): review and sign');
  assert.equal(al.detail.copy, undefined, 'a has no copy button');

  const m = require('../src/alerts/format').message(al);
  assert.equal(m.subject, 'RektBull: Smart money bought MEME on Base');
  assert.equal(m.action, 'Review the buy');
  assert.equal(m.url, `https://rektbull.test/trade?chain=base&token=${MEME}&side=buy#trade-card`);

  // Read again over the same block: nothing new, no second alert.
  await db.query(`UPDATE wallet_tracker_cursors SET block = 1001 WHERE chain = 'base'`);
  await wt.tick();
  assert.equal((await db.query('SELECT count(*)::int AS n FROM monitor_alerts')).rows[0].n, 2);

  // A sale for USDC: a swap in the logs, no checks, the token page offered.
  head = 1004;
  blockLogs = [log(H(43), MEME, W, POOL, 1000n * 10n ** 18n, 1004), log(H(43), USDC, POOL, W, 250_000000n, 1004)];
  await wt.tick();
  const { rows: [sale] } = await db.query(`SELECT * FROM monitor_alerts WHERE account_id = $1 AND detail->>'side' = 'sell'`, [a.id]);
  assert.equal(sale.title, 'Smart money sold MEME on Base');
  assert.deepEqual(sale.detail.reasons.map(x => x.text), ['Smart money sold 1,000 MEME for 250 USDC']);
  assert.equal(sale.detail.link, `/token?chain=base&token=${MEME}`);
  assert.equal(require('../src/alerts/format').message(sale).action, 'See the token');
  assert.equal(sale.detail.copy, undefined, 'a sale carries no copy');
  assert.equal(copySales.length, 1);
  assert.deepEqual(copySales[0].slice(0, 3), ['base', W, MEME], 'the sale fires the copies\' stop-losses on its coin');
  assert.equal(copySales[0][3].copy.tx, H(43));

  // The page's list: the trade, with its links.
  l = await wt.list(a.id);
  assert.deepEqual(l.trades.map(x => [x.side, Number(x.amount)]), [['sell', 1000], ['buy', 1234567]], 'newest first');
  assert.deepEqual([l.trades[1].label, l.trades[1].buy, l.trades[1].page], ['Smart money', `/trade?chain=base&token=${MEME}&side=buy#trade-card`, `/token?chain=base&token=${MEME}`]);
  assert.deepEqual(l.trades[0].other, { token: USDC, symbol: 'USDC', amount: 250 });
  assert.equal((await wt.list(c.id)).alerts_on, false);

  // Far behind, with block times the node won't give (missing, or the request refused). Last read under two minutes
  // ago: every missed block came after it, so they're all young enough and the read goes on from the cursor (a sale
  // or an alert in them isn't lost). Last read longer ago: how old they are can't be told, so none of their trades is
  // read (one could start a copy at today's prices); the read starts again from the newest block, and isn't stuck on it.
  // The last read's age is taken when it's decided, so a slow lookup counts (just under two minutes, then 1.5 s more).
  // Read on without block times, a buy is recorded and alerted but starts no automatic copy (its age can't be told:
  // the node's newest block may have been minutes old), and a sale still fires the copies' exits.
  const memeB = require('../src/trade/memeBudgets'), dexB = require('../src/trade/dexBudgets');
  const realMemeBuy = memeB.onFollowedBuy, realDexBuy = dexB.onFollowedBuy;
  // b copies W automatically, with a copy budget open on Base and both copy services on (the handlers, stood in for,
  // check the budgets again themselves).
  const env = require('../src/config/env');
  const realFlags = [env.memeBudgetsEnabled, env.dexBudgetsEnabled];
  env.memeBudgetsEnabled = env.dexBudgetsEnabled = true;
  t.after(() => { [env.memeBudgetsEnabled, env.dexBudgetsEnabled] = realFlags; });
  await db.query(`UPDATE followed_wallets SET auto_copy = true WHERE account_id = $1 AND address = $2`, [b.id, W]);
  const { rows: [dexBudget] } = await db.query(
    `INSERT INTO dex_budgets (account_id, chain, contract, owner, executor, checker, quote, quote_symbol, quote_decimals, per_trade, period_max, period_secs, max_buys, total_max, max_mcap, min_liquidity, max_impact_bps, max_loss_bps, valid_until, state)
     VALUES ($1, 'base', '0x${'11'.repeat(20)}', '0x${'cd'.repeat(20)}', '0x${'22'.repeat(20)}', '0x${'33'.repeat(20)}', '0x${'44'.repeat(20)}', 'WETH', 18, 1, 1, 3600, 1, 1, 1, 1, 100, 100, now() + interval '1 day', 'open') RETURNING id`, [b.id]);
  const autoCopied = [];
  memeB.onFollowedBuy = async (...a) => { autoCopied.push(['meme', ...a]); };
  dexB.onFollowedBuy = async (...a) => { autoCopied.push(['dex', ...a]); };
  let n = 0;
  for (const answer of ['no time', 'refused']) {
    for (const lastRead of ['recent', 'old', 'slow lookup', 'slow answer']) {
      head = 1004 + 60 + 50;
      logsAsked.length = 0;
      autoCopied.length = 0;
      copySales.length = 0;
      const buy = H(200 + n++), sale = H(200 + n++);
      blockLogs = [log(buy, MEME, POOL, W, 5n * 10n ** 18n, 1050), log(sale, MEME, W, POOL, 1n * 10n ** 18n, 1060), log(sale, USDC, POOL, W, 1_000000n, 1060)];
      await db.query(`UPDATE wallet_tracker_cursors SET block = 1004, updated_at = now() - make_interval(secs => $1) WHERE chain = 'base'`,
        [{ recent: 30, old: wt.MAX_BEHIND_S + 30, 'slow lookup': wt.MAX_BEHIND_S - 0.5, 'slow answer': wt.MAX_BEHIND_S - 0.5 }[lastRead]]);
      // A slow answer from the database to the cursor's query: its wait counts too.
      const realQuery = db.query;
      if (lastRead === 'slow answer') {
        db.query = async (...a) => {
          const r = await realQuery.apply(db, a);
          if (String(a[0]).includes('clock_timestamp() AS seen_at')) await new Promise(res => setTimeout(res, 1500));
          return r;
        };
      }
      const blockTimes = rpc.evmRpc;
      rpc.evmRpc = async (chain, method, params) => {
        if (method !== 'eth_getBlockByNumber') return blockTimes(chain, method, params);
        if (lastRead === 'slow lookup') await new Promise(r => setTimeout(r, 1500));
        return answer === 'no time' ? {} : Promise.reject(new Error('refused'));
      };
      try { await wt.tick(); } finally { rpc.evmRpc = blockTimes; db.query = realQuery; }
      const base = logsAsked.filter(x => x.chain === 'base');
      assert.deepEqual([base[0]?.from, base[0]?.to], [lastRead === 'recent' ? 1005 : head, head],
        `${lastRead === 'recent' ? 'on from the cursor' : 'from the newest block'} (${answer}, last read ${lastRead})`);
      assert.equal(Number((await db.query(`SELECT block FROM wallet_tracker_cursors WHERE chain = 'base'`)).rows[0].block), head);
      // (The stand-in node gives these logs for any range, so even the read from the newest block finds them.)
      const seenTrades = (await db.query(`SELECT side FROM wallet_trades WHERE chain = 'base' AND tx_hash = ANY($1) ORDER BY side`, [[buy, sale]])).rows.map(x => x.side);
      if (lastRead === 'recent') {
        assert.deepEqual(seenTrades, ['buy', 'sell'], `recorded (${answer})`);
        assert.deepEqual(autoCopied, [], `no automatic copy of a buy of unknown age (${answer})`);
        assert.equal(copySales.length, 1, `the sale fires the copies' exits (${answer})`);
      }
    }
  }
  memeB.onFollowedBuy = realMemeBuy; dexB.onFollowedBuy = realDexBuy;
  blockLogs = [];

  // A buy starts the automatic copies only if its own block is at most two minutes old, by that block's time: not the
  // newest block's number (a node can give one minutes old) nor how far behind the read is. Here the reads are 10
  // blocks behind (no pace lookup) and 60 behind (dated by the pace).
  for (const gap of [10, 60]) {
    for (const [what, blockTime, copied] of [
      ['a fresh buy', null, true],
      ['an old buy (a stale newest block)', Math.floor(Date.now() / 1000) - wt.MAX_BEHIND_S - 200, false],
      ['a buy whose block time can\'t be read', 0, false],
    ]) {
      head += gap;
      const block = head - 1;
      autoCopied.length = 0;
      if (blockTime !== null) stale[block] = blockTime;
      memeB.onFollowedBuy = async (...a) => { autoCopied.push(['meme', ...a]); };
      dexB.onFollowedBuy = async (...a) => { autoCopied.push(['dex', ...a]); };
      const tx = H(300 + n++);
      blockLogs = [log(tx, MEME, POOL, W, 5n * 10n ** 18n, block)];
      logsAsked.length = 0;
      try { await wt.tick(); } finally { memeB.onFollowedBuy = realMemeBuy; dexB.onFollowedBuy = realDexBuy; blockLogs = []; delete stale[block]; }
      assert.equal(logsAsked.find(x => x.chain === 'base')?.from, head - gap + 1, `read on from the cursor (${gap} behind)`);
      assert.equal((await db.query(`SELECT count(*)::int AS n FROM wallet_trades WHERE tx_hash = $1`, [tx])).rows[0].n, 1, `${what}: recorded`);
      assert.deepEqual(autoCopied.map(x => x[0]), copied ? ['meme', 'dex'] : [], `${what}, ${gap} blocks behind`);
    }
  }

  // Each copy carries its buy's deadline (its block's time plus two minutes), checked when the signal's row is written
  // (test/memeBudgets.test.js, test/dexBudgets.test.js): a buy checked under 2 s short of two minutes old, then a slow
  // block time (2.5 s) for the next buy, is past its deadline by the time its copy would start, so none starts. The stand-ins here
  // apply the same rule the database does.
  {
    head += 5;
    const nowS = Math.floor(Date.now() / 1000);
    const first = head - 3, second = head - 1;
    const firstTime = nowS - (wt.MAX_BEHIND_S - 2);
    stale[first] = firstTime;
    const taken = [];
    const handler = kind => async (...a) => { const { notAfter } = a[a.length - 1]; taken.push({ kind, notAfter, ok: Date.now() / 1000 <= notAfter }); };
    memeB.onFollowedBuy = handler('meme');
    dexB.onFollowedBuy = handler('dex');
    const blockTimes = rpc.evmRpc;
    rpc.evmRpc = async (chain, method, params) => {
      if (method === 'eth_getBlockByNumber' && Number(params[0]) === second) await new Promise(r => setTimeout(r, 2500));
      return blockTimes(chain, method, params);
    };
    blockLogs = [log(H(400), MEME, POOL, W, 5n * 10n ** 18n, first), log(H(401), MEME, POOL, W, 5n * 10n ** 18n, second)];
    try { await wt.tick(); } finally { rpc.evmRpc = blockTimes; memeB.onFollowedBuy = realMemeBuy; dexB.onFollowedBuy = realDexBuy; blockLogs = []; delete stale[first]; }
    const firstTaken = taken.filter(x => x.notAfter === firstTime + wt.MAX_BEHIND_S);
    assert.equal(firstTaken.length, 2, 'both handlers are given the first buy\'s deadline: its block\'s time plus two minutes');
    assert.ok(firstTaken.every(x => !x.ok), 'its deadline passed during the wait: no copy');
    const secondTaken = taken.filter(x => !firstTaken.includes(x));
    assert.deepEqual(secondTaken.map(x => [x.kind, x.ok]), [['meme', true], ['dex', true]], 'the second buy, fresh, is copied');
  }

  // The alerts don't wait for the copies' block-time lookups: a buy whose block time takes 3 s is alerted before it's
  // in. A block time that can't be read is asked for once in a batch, however many of its buys are in that block; all
  // of a batch's lookups end within LOOKUP.ms (a time not in by then: not copied; none started after it). And no block time is asked for when
  // nobody copies the wallet automatically (auto_copy, with a copy budget open on that chain), or when copying is off.
  {
    const myAgents = require('../src/services/myAgents');
    const realRaise = myAgents.raise;
    const events = [];
    myAgents.raise = async (...a) => { events.push('alert'); return realRaise.apply(myAgents, a); };
    memeB.onFollowedBuy = async () => { events.push('copy'); };
    dexB.onFollowedBuy = async () => { events.push('copy'); };
    const blockTimes = rpc.evmRpc;
    const asked = [];
    let lookup;
    rpc.evmRpc = async (chain, method, params) => {
      if (method !== 'eth_getBlockByNumber' || chain !== 'base') return blockTimes(chain, method, params);
      asked.push(Number(params[0]));
      if (lookup === 'refused') throw new Error('refused');
      await new Promise(r => setTimeout(r, lookup === 'slow' ? 3000 : 2500));
      events.push('block time');
      return blockTimes(chain, method, params);
    };
    const realLookup = wt.LOOKUP.ms;
    const run = async (how, buys, { blocks = 1 } = {}) => {
      lookup = how;
      head += 3 + blocks;
      blockLogs = Array.from({ length: buys }, (_, i) => log(H(500 + n++), MEME, POOL, W, 5n * 10n ** 18n, head - 1 - (i % blocks)));
      events.length = 0;
      asked.length = 0;
      wt.alertWindow().left = wt.ALERTS_PER_TICK; // (the earlier reads may have spent this window's alerts)
      const started = Date.now();
      try { await wt.tick(); } finally { blockLogs = []; }
      return Date.now() - started;
    };
    try {
      await run('slow', 1);
      assert.deepEqual(events, ['alert', 'alert', 'block time', 'copy', 'copy'], 'both followers alerted before the block time is in; then the copies');

      await run('refused', 3);
      assert.deepEqual(asked, [head - 1], 'one lookup for the three buys in that block');
      assert.equal(events.filter(e => e === 'copy').length, 0, 'not copied: their age can\'t be told');
      assert.equal(events.filter(e => e === 'alert').length, 6, 'alerted');

      wt.LOOKUP.ms = 300;
      // With the clock running behind the timers (a timer can fire before the clock shows its time; here the clock runs
      // 10% slow), none starts once the time is up either.
      const realNow = Date.now, from = realNow();
      Date.now = () => from + Math.floor((realNow() - from) * 0.9);
      let took;
      try { took = await run('late', 6, { blocks: 6 }); } finally { Date.now = realNow; }
      assert.ok(took < 2000, `the lookups end within LOOKUP.ms (the read took ${took} ms)`);
      assert.equal(asked.length, 4, 'four lookups at a time, and none started once the time is up');
      assert.equal(events.filter(e => e === 'copy').length, 0, 'not copied: their block times weren\'t in');
      wt.LOOKUP.ms = realLookup;
      await new Promise(r => setTimeout(r, 2600)); // (the late answer, for nothing)

      await db.query(`UPDATE followed_wallets SET auto_copy = false WHERE account_id = $1 AND address = $2`, [b.id, W]);
      await run('slow', 1);
      assert.deepEqual([asked, events], [[], ['alert', 'alert']], 'nobody copies W automatically: no block time asked for');
      await db.query(`UPDATE followed_wallets SET auto_copy = true WHERE account_id = $1 AND address = $2`, [b.id, W]);
      // auto_copy on, but no copy budget open on Base: no block time asked for either.
      await db.query(`UPDATE dex_budgets SET state = 'cancelled' WHERE id = $1`, [dexBudget.id]);
      await db.query(
        `INSERT INTO meme_budgets (account_id, chain, contract, owner, executor, quote, quote_symbol, kind, per_trade, period_max, period_secs, max_buys, total_max, max_mcap, max_loss_bps, valid_until, state)
         VALUES ($1, 'base', '0x${'11'.repeat(20)}', '0x${'cd'.repeat(20)}', '0x${'22'.repeat(20)}', '0x${'44'.repeat(20)}', 'WETH', $2, 1, 1, 3600, 1, 1, 1, 100, now() + interval '1 day', 'open'),
                ($1, 'bsc', '0x${'11'.repeat(20)}', '0x${'cd'.repeat(20)}', '0x${'22'.repeat(20)}', '0x${'55'.repeat(20)}', 'WBNB', 'copy', 1, 1, 3600, 1, 1, 1, 100, now() + interval '1 day', 'open')`, [b.id, 'snipe']);
      await run('slow', 1);
      assert.deepEqual([asked, events], [[], ['alert', 'alert']], 'no open copy budget on Base (a closed one, a sniping one, one on BNB Chain): no block time asked for');
      // A meme copy budget open on Base counts as well.
      await db.query(`UPDATE meme_budgets SET kind = 'copy' WHERE account_id = $1 AND chain = 'base'`, [b.id]);
      await run('slow', 1);
      assert.equal(asked.length, 1, 'a meme copy budget on Base: asked for');
      await db.query(`DELETE FROM meme_budgets WHERE account_id = $1`, [b.id]);
      await db.query(`UPDATE dex_budgets SET state = 'open' WHERE id = $1`, [dexBudget.id]);
      env.memeBudgetsEnabled = env.dexBudgetsEnabled = false;
      await run('slow', 1);
      assert.deepEqual([asked, events], [[], ['alert', 'alert']], 'copying off: no block time asked for');
    } finally {
      myAgents.raise = realRaise; rpc.evmRpc = blockTimes; memeB.onFollowedBuy = realMemeBuy; dexB.onFollowedBuy = realDexBuy;
      wt.LOOKUP.ms = realLookup; env.memeBudgetsEnabled = env.dexBudgetsEnabled = true;
    }
  }

  // The cursor is stamped with the time from before the newest block was asked for, not when the read's work ends.
  {
    head += 2;
    let askedAt;
    const blockTimes = rpc.evmRpc;
    rpc.evmRpc = async (chain, method, params) => {
      if (chain === 'base' && method === 'eth_blockNumber') askedAt = (await db.query('SELECT clock_timestamp() AS t')).rows[0].t;
      return blockTimes(chain, method, params);
    };
    const logsOf = rpc.evmTopicLogs;
    rpc.evmTopicLogs = async (...a) => { await new Promise(r => setTimeout(r, 300)); return logsOf(...a); }; // a slow read
    try { await wt.tick(); } finally { rpc.evmRpc = blockTimes; rpc.evmTopicLogs = logsOf; }
    const { rows: [c] } = await db.query(`SELECT block, updated_at, clock_timestamp() - updated_at > interval '0.3 s' AS slow FROM wallet_tracker_cursors WHERE chain = 'base'`);
    assert.equal(Number(c.block), head);
    assert.ok(askedAt && c.updated_at <= askedAt, 'stamped before the newest block was asked for');
    assert.equal(c.slow, true, 'not the time the write was made');
  }

  // A slow read, then the next read far behind with block times unreadable: the slow read's work doesn't make the
  // missed blocks look younger. Its stamp is moved back as if it were (two minutes less 1 s) ago; counted from the
  // stamp (before the newest block was asked for, 1.5 s before the write), that's past two minutes, so the read
  // starts again from the newest block. Counted from the write's time it would have read on.
  {
    head += 2;
    const logsOf = rpc.evmTopicLogs;
    rpc.evmTopicLogs = async (...a) => { await new Promise(r => setTimeout(r, 1500)); return logsOf(...a); }; // a slow read
    try { await wt.tick(); } finally { rpc.evmTopicLogs = logsOf; }
    await db.query(`UPDATE wallet_tracker_cursors SET updated_at = updated_at - make_interval(secs => $1) WHERE chain = 'base'`, [wt.MAX_BEHIND_S - 1]);
    head += 60;
    logsAsked.length = 0;
    // No pace kept from the reads above: the lookup is made, and refused.
    require('../src/lib/cache')._memory.delete('tracker:pace:base');
    await db.query(`DELETE FROM cache WHERE key = 'tracker:pace:base'`);
    const blockTimes = rpc.evmRpc;
    rpc.evmRpc = async (chain, method, params) => (method === 'eth_getBlockByNumber' ? Promise.reject(new Error('refused')) : blockTimes(chain, method, params));
    try { await wt.tick(); } finally { rpc.evmRpc = blockTimes; }
    assert.deepEqual([logsAsked.find(x => x.chain === 'base')?.from, logsAsked.find(x => x.chain === 'base')?.to], [head, head], 'a slow read then a failed lookup: from the newest block');
  }
  await db.query(`UPDATE wallet_tracker_cursors SET block = 1004 WHERE chain = 'base'`);

  // Far behind (the worker was down): starts again from the newest block instead of alerting old trades.
  head = 1004 + 60 + 50; // two minutes at a block every 2 seconds is 60 blocks
  logsAsked.length = 0;
  await wt.tick();
  assert.deepEqual([logsAsked[0].from, logsAsked[0].to], [head, head]);

  // The agent's card: set up, and its schedule.
  const card = (await require('../src/services/myAgents').list(a.id)).agents.find(x => x.id === 'wallet_tracker');
  assert.deepEqual([card.enabled, card.status.state, card.schedule], [true, 'on', 'Within seconds of each trade']);
  const none = (await require('../src/services/myAgents').list((await db.query(`INSERT INTO accounts (wallet) VALUES ('0x${'12'.repeat(20)}') RETURNING id`)).rows[0].id)).agents.find(x => x.id === 'wallet_tracker');
  assert.equal(none.status.state, 'needs_setup');

  // Your data: what you follow is in the export, and deleted with the rest.
  const myData = require('../src/privacy/myData');
  assert.deepEqual((await myData.exportAll({ id: b.id })).followed_wallets.map(w => w.address), [W]);
  // Not while a budget is open (sign-in audit SI-5): it would go on trading with nowhere to send its alerts.
  const { rows: openBudgets } = await db.query(`SELECT id FROM dex_budgets WHERE account_id = $1 AND state = 'open'`, [b.id]);
  if (openBudgets.length) {
    await assert.rejects(myData.deleteMine({ id: b.id }, { confirm: 'DELETE' }), /End your DEX copy-trading budgets first/);
    await db.query(`UPDATE dex_budgets SET state = 'cancelled' WHERE account_id = $1 AND state = 'open'`, [b.id]);
  }
  const gone = await myData.deleteMine({ id: b.id }, { confirm: 'DELETE' });
  assert.equal(gone.removed.followed_wallets, 1);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM followed_wallets WHERE account_id = $1', [b.id])).rows[0].n, 0);
});
