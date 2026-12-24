/**
 * Copy trading on Polymarket (polymarket/copy.js): following a trader, their trades read into signals, alerts,
 * one-tap copies the user's wallet signs (with their price bounds), automatic copies through RektBull's Session Key
 * (buys within the key's limits and the price limit, sales of only what copying bought, in proportion, never stopped
 * by the region), the AI builder code on automatic copies, fills matched to the account by the order's hash, and the
 * AI's entries planned by the worker and placed by the trade service. Polymarket is a stand-in; keys are made at run
 * time. The database parts need TEST_DATABASE_URL.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { ethers } = require('ethers');

const sessionKey = ethers.Wallet.createRandom();
const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', DATABASE_URL: DB || '',
  POLYMARKET_ENABLED: 'true', POLYMARKET_AUTO_ENABLED: 'true', POLYMARKET_COPY_ENABLED: 'true', POLYMARKET_SESSION_ADDRESS: sessionKey.address,
  POLYMARKET_BUILDER_CODE: '0x' + 'aa'.repeat(32), POLYMARKET_AI_BUILDER_CODE: '0x' + 'bb'.repeat(32),
  POLYMARKET_BUILDER_API_KEY: 'k', POLYMARKET_BUILDER_API_SECRET: 'c2VjcmV0', POLYMARKET_BUILDER_API_PASSPHRASE: 'p',
});

const copy = require('../src/polymarket/copy');
const auto = require('../src/polymarket/auto');
const pm = require('../src/providers/polymarket');
const desk = require('../src/polymarket/desk');
const markets = require('../src/polymarket/markets');
const pmWallets = require('../src/polymarket/wallets');
const settings = require('../src/admin/settings');

const ASSET = '94559586571241563470235664821564670251180951772614764383113614156422396181162';
const LEADER = '0x' + '1e'.repeat(20);

test('fills as trades: a transaction\'s fills in one outcome and side added up, each log once, prices between 0 and 1', () => {
  const tx = `0x${'ab'.repeat(32)}`;
  const g = copy.groupFills([
    { key: 'a', tx: tx.toUpperCase().replace('0X', '0x'), side: 0, token: '7', making: '30000000', taking: '60000000', at: 100 },
    { key: 'b', tx, side: 0, token: '7', making: '20000000', taking: '25000000', at: 101 },
    { key: 'b', tx, side: 0, token: '7', making: '20000000', taking: '25000000', at: 101 }, // the same log again
    { key: 'c', tx, side: 1, token: '7', making: '10000000', taking: '7000000', at: 101 }, // a sale: shares for pUSD
    { key: 'd', tx, side: 2, token: '7', making: '1', taking: '1', at: 101 }, // no such side
    { key: 'e', tx, side: 0, token: '0x7', making: '1', taking: '2', at: 101 }, // not a token id
    { key: 'f', tx, side: 0, token: '8', making: '5000000', taking: '4000000', at: 101 }, // $1.25 a share: no such price
    { key: 'g', tx: '0x12', side: 0, token: '7', making: '1', taking: '2', at: 101 }, // not a transaction
    null,
  ]);
  assert.deepEqual(g.map(x => [x.side, x.token_id, x.tx_hash, Math.round(x.shares * 1e6) / 1e6, Math.round(x.usd * 1e6) / 1e6, Math.round(x.price * 1e6) / 1e6, x.traded_at]), [
    ['BUY', '7', tx, 85, 50, 0.588235, 101],
    ['SELL', '7', tx, 10, 7, 0.7, 101],
  ]);
});

test('a trader is followed by their wallet, or a polymarket.com profile link with it; a username alone is refused', () => {
  assert.equal(copy.leaderFrom(LEADER.toUpperCase().replace('0X', '0x')), LEADER);
  assert.equal(copy.leaderFrom(`https://polymarket.com/profile/${LEADER}`), LEADER);
  assert.equal(copy.leaderFrom(`https://polymarket.com/profile/${LEADER}?tab=activity`), LEADER);
  assert.throws(() => copy.leaderFrom('@somebody'), /username alone/);
  assert.throws(() => copy.leaderFrom('0x1234'), /40 hex/);
});

test('one transaction\'s fills in one outcome and side are one signal, at their average price', () => {
  const t = (tx, side, size, price, ts = 100, token = ASSET) => ({ transaction_hash: tx, side, size, price, timestamp: ts, token_id: token, slug: 'alpha', outcome: 'Yes', title: 'Alpha?' });
  const g = copy.groupTrades([t('0xA', 'BUY', 100, 0.5), t('0xA', 'BUY', 100, 0.6, 101), t('0xA', 'SELL', 10, 0.55), t('0xB', 'BUY', 5, 0.4, 200), t('0xC', 'BUY', 0, 0.4)]);
  assert.equal(g.length, 3, 'the empty fill is dropped');
  const a = g.find(x => x.tx_hash === '0xa' && x.side === 'BUY');
  assert.equal(a.shares, 200); assert.equal(a.usd, 110); assert.equal(a.price, 0.55); assert.equal(a.traded_at, 101);
  assert.equal(g[0].tx_hash, '0xb', 'newest first');
});

test('a trader\'s standing is their own row, whether the board answers with a list, one row, or nothing', async () => {
  const get = pm.http.get;
  const who = n => '0x' + String(n).repeat(40);
  const answers = {
    [who(1)]: { data: [{ user_id: who(1).toUpperCase().replace('0X', '0x'), user_name: 'Listed', pnl: 5 }] },
    [who(2)]: { data: { user_id: who(2), user_name: 'Wrapped', pnl: 6 } },
    [who(3)]: { user_id: who(3), user_name: 'Bare', pnl: 7 },
    [who(4)]: { data: [{ user_id: who(9), user_name: 'Somebody else' }] },
    [who(5)]: { data: [] },
  };
  pm.http.get = async (url, { params }) => ({ status: 200, data: answers[params.user] });
  try {
    assert.equal((await pm.standing(who(1), 'week')).user_name, 'Listed');
    assert.equal((await pm.standing(who(2), 'week')).user_name, 'Wrapped');
    assert.equal((await pm.standing(who(3), 'week')).user_name, 'Bare');
    assert.equal(await pm.standing(who(4), 'week'), null, 'never another trader\'s row');
    assert.equal(await pm.standing(who(5), 'week'), null);
  } finally {
    pm.http.get = get;
  }
});

test('the disclosures: who keeps the rules, the fee, the most you can lose, and that traders aren\'t vetted', () => {
  const s = copy.status();
  assert.match(s.enforced_by_rektbull, /not onchain/);
  assert.match(s.automatic, /what copying bought for that trader only/);
  assert.match(s.automatic, /stays in your Polymarket wallet/);
  assert.match(s.fee, /AI builder fee: 1% of what fills/); assert.match(s.fee, /no AI credits/); assert.match(s.fee, /One-tap copies carry the usual 0\.1%/);
  assert.match(s.most_you_can_lose, /Polymarket wallet/);
  assert.match(s.not_advice, /doesn't vet traders/);
  assert.match(s.doesnt_copy, /isn't chased/);
});

test('following, reading, and copying', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  settings.reset();
  auto.setSignerForTests(sessionKey);

  const owner = ethers.Wallet.createRandom();
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING *', [owner.address.toLowerCase()]);
  acct.sw = acct.wallet; // signed in with the wallet that authorises the Session Key
  const WALLET = require('../src/polymarket/wallets').depositWalletAddress(owner.address);
  const later = new Date(Date.now() + 30 * 86400000);
  const newSession = async (over = {}) => (await db.query(
    `INSERT INTO polymarket_sessions (id, account_id, signer, wallet, session_signer, valid_until, stop_at, max_order_usd, max_day_usd, status, country, ai_entries)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', $10, $11) RETURNING *`,
    [crypto.randomUUID(), acct.id, acct.wallet, WALLET.toLowerCase(), sessionKey.address.toLowerCase(), Math.floor(Date.now() / 1000) + 170 * 86400, later,
      over.max_order_usd ?? 40, over.max_day_usd ?? 70, over.country ?? 'MX', over.ai_entries ?? false])).rows[0];

  // Stand-in Polymarket: the trader's trades, positions, the book and market, RektBull's key's credentials, the order.
  let leaderTrades = [];
  const positions = new Map(); // wallet -> size of ASSET
  const real = { trades: pm.trades, context: desk.context, positionsFor: markets.positionsFor, book: pm.book, market: pm.market };
  t.after(() => { Object.assign(pm, { trades: real.trades, book: real.book, market: real.market }); desk.context = real.context; markets.positionsFor = real.positionsFor; });
  const walletTrades = new Map(); // the user's own trades (the Deposit Wallet), by wallet
  pm.trades = async user => ({ trades: String(user).toLowerCase() === LEADER.toLowerCase() ? leaderTrades : walletTrades.get(String(user).toLowerCase()) || [], complete: true });
  markets.positionsFor = async w => ({ positions: positions.has(w.toLowerCase()) ? [{ asset_id: ASSET, size: positions.get(w.toLowerCase()) }] : [], totals: {} });
  // The trader's shares on Polygon (unread unless a test sets them: the Data API's figure is used then).
  const chainShares = new Map();
  const realSharesOf = pmWallets.sharesOf;
  t.after(() => { pmWallets.sharesOf = realSharesOf; });
  pmWallets.sharesOf = async w => { if (!chainShares.has(w.toLowerCase())) throw new Error('not read in this test'); return chainShares.get(w.toLowerCase()); };
  const book = { asset_id: ASSET, position_system: 'ctf', neg_risk: false, tick_size: '0.01', min_order_size: '5', bids: [{ price: 0.5, size: 400 }, { price: 0.45, size: 400 }], asks: [{ price: 0.52, size: 500 }, { price: 0.6, size: 500 }], best_bid: 0.5, best_ask: 0.52 };
  let endDate = new Date(Date.now() + 10 * 86400000).toISOString();
  let liquidity = 20000;
  desk.context = async () => ({ book, market: { platform_fee: null, end_date: endDate, accepting_orders: true, liquidity_usd: liquidity } });
  const sent = [];
  let answer = () => ({ status: 'matched', making: 40e6, taking: 76e6 });
  pm.http.get = async url => (url.endsWith('/auth/derive-api-key') ? { status: 200, data: { apiKey: 'rk-key', secret: Buffer.from('s3cret').toString('base64'), passphrase: 'pp' } } : { status: 404, data: {} });
  pm.http.post = async (url, body) => {
    sent.push(JSON.parse(body));
    const a = answer(JSON.parse(body));
    return { status: 200, data: { success: true, orderID: `0xorder${sent.length}`, status: a.status, makingAmount: String(a.making), takingAmount: String(a.taking) } };
  };
  const now = () => Math.floor(Date.now() / 1000);
  let txn = 0;
  const trade = (side, size, price, ago = 0) => ({ transaction_hash: `0x${(++txn).toString(16).padStart(64, '0')}`, side, size, price, timestamp: now() - ago, token_id: ASSET, slug: 'alpha', event_slug: 'alpha-event', outcome: 'Yes', title: 'Will alpha happen?' });

  let follow;
  await t.test('following: refused for the user\'s own wallets and for automatic copies without a key; only what comes after counts', async () => {
    await assert.rejects(copy.follow(acct, { leader: acct.wallet }), /your own wallet/);
    await assert.rejects(copy.follow(acct, { leader: WALLET }), /your own wallet/);
    await assert.rejects(copy.follow(acct, { leader: sessionKey.address }), /RektBull's key/);
    await assert.rejects(copy.follow(acct, { leader: LEADER, automatic: true }), err => err.code === 'no_session');
    await assert.rejects(copy.follow(acct, { leader: LEADER, order_usd: 2 }), /\$5/);
    await assert.rejects(copy.follow(acct, { leader: LEADER, max_over_cents: 25 }), /0 to 20/);
    leaderTrades = [trade('BUY', 100, 0.5, 3600)]; // before the follow: never copied
    const r = await copy.follow(acct, { leader: LEADER, label: 'Whale', order_usd: 30 });
    follow = r.follow;
    assert.equal(follow.automatic, false); assert.equal(follow.max_over_cents, 3); assert.equal(follow.follow_sells, true);
    await assert.rejects(copy.follow(acct, { leader: LEADER }), err => err.code === 'already_following');
    await copy.watch(LEADER);
    const { rows } = await db.query('SELECT * FROM polymarket_copy_signals');
    assert.equal(rows.length, 0, 'what the trader did before the follow isn\'t read in');
  });

  await t.test('a new trade is a signal, alerted with a link to copy it; nothing is sent while copies aren\'t automatic', async () => {
    leaderTrades = [trade('BUY', 60, 0.5), trade('BUY', 40, 0.51), ...leaderTrades];
    leaderTrades[1].transaction_hash = leaderTrades[0].transaction_hash; // two fills, one transaction
    assert.equal(await copy.watch(LEADER), 1);
    const { rows: [a] } = await db.query(`SELECT * FROM monitor_alerts WHERE kind = 'polymarket_copy'`);
    assert.match(a.title, /Whale bought Yes at 50\.4¢ \(\$50\): Will alpha happen\?/);
    assert.match(a.detail.link, /^\/predictions\?signal=\d+#copy-card$/);
    assert.equal(a.detail.automatic, false);
    const m = require('../src/alerts/format').message(a);
    assert.equal(m.action, 'Review and copy');
    assert.equal(await copy.watch(LEADER), 0, 'read again: not counted twice');
    assert.equal(sent.length, 0);
    // The follow can't be read just before the trade is handled: the signal is already recorded, so it's alerted with
    // the follow as the pass read it (no later pass would).
    const q = db.query;
    db.query = function (sql, ...a) {
      if (/^SELECT \* FROM polymarket_copy_follows WHERE status = 'active' AND id/.test(sql)) { db.query = q; return Promise.reject(new Error('read failed')); }
      return q.call(this, sql, ...a);
    };
    leaderTrades = [trade('BUY', 100, 0.504), ...leaderTrades]; // as the trade above: the next test copies the newest
    try { assert.equal(await copy.watch(LEADER), 1); } finally { db.query = q; }
    const { rows: alerts } = await db.query(`SELECT * FROM monitor_alerts WHERE kind = 'polymarket_copy' ORDER BY id`);
    assert.equal(alerts.length, 2, 'alerted though the read failed');
    assert.match(alerts[1].title, /Whale bought Yes at 50\.4¢ \(\$50\)/);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM polymarket_copy_orders')).rows[0].n, 0, 'no copy row: copies aren\'t automatic');
    assert.equal(sent.length, 0);
  });

  await t.test('a one-tap copy: the user\'s own wallet, the main builder code, never past the trader\'s price plus the limit', async () => {
    const { rows: [sig] } = await db.query(`SELECT * FROM polymarket_copy_signals WHERE traded_at > $1 ORDER BY id DESC LIMIT 1`, [now() - 600]);
    pm.book = async () => ({ ...book, asset_id: ASSET, market: '0xcond', bids: book.bids.map(x => ({ price: String(x.price), size: String(x.size) })), asks: book.asks.map(x => ({ price: String(x.price), size: String(x.size) })) });
    pm.market = async () => ({ id: '1', slug: 'alpha', question: 'Will alpha happen?', conditionId: '0xcond', outcomes: '["Yes","No"]', outcomePrices: '["0.52","0.48"]', clobTokenIds: JSON.stringify([ASSET, '2']), active: true, closed: false, acceptingOrders: true, orderPriceMinTickSize: 0.01, orderMinSize: 5, endDate: endDate });
    const p = await copy.prepareCopy(acct, sig.id, { amount_usd: 20 });
    assert.equal(p.body.order.builder, '0x' + 'aa'.repeat(32), 'the main code: the user decides a one-tap copy');
    assert.equal(p.body.order.maker, WALLET, 'for the user\'s own Polymarket wallet');
    assert.equal(p.typed_data.primaryType, 'TypedDataSign', 'which the user\'s own key signs (ERC-7739)');
    assert.equal(p.copy.max_price, 0.534);
    const { rows: [o] } = await db.query('SELECT * FROM polymarket_orders WHERE id = $1', [p.id]);
    assert.equal(o.source, 'copy'); assert.equal(Number(o.copy_signal_id), Number(sig.id));
    // $600 would walk the book up to 60¢: past 50.4¢ + 3¢.
    await assert.rejects(copy.prepareCopy(acct, sig.id, { amount_usd: 600 }), err => err.code === 'past_copy_limit');
    // A stranger can't copy from someone else's follows.
    const { rows: [other] } = await db.query(`INSERT INTO accounts (wallet) VALUES ('0x${'b2'.repeat(20)}') RETURNING *`);
    await assert.rejects(copy.prepareCopy(other, sig.id, {}), err => err.code === 'not_following');
  });

  let sess;
  await t.test('automatic copies: on only with an active key; a buy is fill-and-kill, the AI code, within the key\'s limits', async () => {
    sess = await newSession();
    const r = await copy.update(acct, follow.id, { automatic: true });
    assert.equal(r.follow.automatic, true);
    leaderTrades = [trade('BUY', 200, 0.5), ...leaderTrades];
    assert.equal(await copy.watch(LEADER), 1);
    assert.equal(sent.length, 1);
    const b = sent[0];
    assert.equal(b.orderType, 'FAK'); assert.equal(b.owner, 'rk-key');
    assert.equal(b.order.side, 'BUY'); assert.equal(b.order.maker, WALLET); assert.equal(b.order.signer, WALLET); assert.equal(b.order.signatureType, 3);
    assert.equal(b.order.builder, '0x' + 'bb'.repeat(32), 'automatic copies carry the AI builder code');
    assert.ok(b.order.signature.endsWith('6492649264926492649264926492649264926492649264926492649264926492'), 'in the session envelope');
    assert.ok(Number(b.order.makerAmount) <= 30e6, 'the follow\'s $30, under the key\'s $40');
    const { rows: [o] } = await db.query('SELECT * FROM polymarket_copy_orders');
    assert.equal(o.status, 'filled'); assert.equal(Number(o.filled_usd), 40); assert.equal(Number(o.filled_shares), 76);
    assert.ok(o.order_hash, 'the hash kept before sending');
    assert.ok(o.signed_at, 'marked signed just before it was posted');
    // Its fills are this account's, by that hash.
    const fills = require('../src/polymarket/fills');
    assert.equal(String(await fills.accountFor({ maker: WALLET.toLowerCase(), takerOrderHash: o.order_hash, tradeType: 'TAKER' })), String(acct.id));
  });

  await t.test('the 24-hour limit is shared, small trades are skipped, the price isn\'t chased, late trades aren\'t copied', async () => {
    // $70 a day less $40 filled: $30 left, so the next buy is at most $30, and fills it all.
    answer = () => ({ status: 'matched', making: 30e6, taking: 48e6 });
    leaderTrades = [trade('BUY', 300, 0.5), ...leaderTrades];
    await copy.watch(LEADER);
    const { rows: [o2] } = await db.query(`SELECT * FROM polymarket_copy_orders ORDER BY created_at DESC LIMIT 1`);
    assert.equal(Number(o2.amount_usd), 30);
    leaderTrades = [trade('BUY', 300, 0.5), ...leaderTrades];
    await copy.watch(LEADER);
    const { rows: [o3] } = await db.query(`SELECT * FROM polymarket_copy_orders ORDER BY created_at DESC LIMIT 1`);
    assert.equal(o3.status, 'skipped'); assert.match(o3.error, /24-hour limit of \$70 is used up/);
    await db.query(`UPDATE polymarket_copy_orders SET created_at = now() - interval '2 days'`);
    assert.equal(await auto.usedToday(sess.id), 0);
    // An order left 'sending' (the service stopped after posting it) counts at its full amount until it's settled.
    await db.query(`UPDATE polymarket_copy_orders SET created_at = now(), filled_usd = NULL, status = 'sending' WHERE id = $1`, [o2.id]);
    assert.equal(await auto.usedToday(sess.id), 30);
    await db.query(`UPDATE polymarket_copy_orders SET created_at = now() - interval '2 days', filled_usd = 30, status = 'filled' WHERE id = $1`, [o2.id]);
    const before =(await db.query('SELECT count(*)::int AS n FROM polymarket_copy_orders')).rows[0].n;
    leaderTrades = [trade('BUY', 10, 0.5), ...leaderTrades]; // $5, under the $20 minimum
    await copy.watch(LEADER);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM polymarket_copy_orders')).rows[0].n, before, 'not even recorded');
    leaderTrades = [trade('BUY', 100, 0.45), ...leaderTrades]; // the book's 52¢ is past 45¢ + 3¢
    await copy.watch(LEADER);
    const { rows: [o4] } = await db.query(`SELECT * FROM polymarket_copy_orders ORDER BY created_at DESC LIMIT 1`);
    assert.equal(o4.status, 'refused'); assert.match(o4.error, /not chased/);
    leaderTrades = [trade('BUY', 100, 0.5, 3600), ...leaderTrades]; // read an hour late (indexed late)
    await db.query(`UPDATE polymarket_copy_leaders SET since = $1`, [now() - 3650]);
    await db.query(`UPDATE polymarket_copy_follows SET created_at = now() - interval '2 hours'`); // made after the follow
    await copy.watch(LEADER);
    const { rows: [o5] } = await db.query(`SELECT * FROM polymarket_copy_orders ORDER BY created_at DESC LIMIT 1`);
    assert.equal(o5.status, 'skipped'); assert.match(o5.error, /too late to copy/);
    endDate = new Date(Date.now() + 3600000).toISOString();
    leaderTrades = [trade('BUY', 100, 0.5), ...leaderTrades];
    await copy.watch(LEADER);
    const { rows: [o6] } = await db.query(`SELECT * FROM polymarket_copy_orders ORDER BY created_at DESC LIMIT 1`);
    assert.equal(o6.status, 'refused'); assert.match(o6.error, /closes in 1 hours/);
    endDate = new Date(Date.now() + 10 * 86400000).toISOString();
  });

  await t.test('a thin book isn\'t copied; a \'delayed\' answer is unknown, counted in full, then read from Polymarket', async () => {
    const latest = async () => (await db.query(`SELECT * FROM polymarket_copy_orders ORDER BY created_at DESC LIMIT 1`)).rows[0];
    const n = sent.length;
    // A market a trader could price by trading with themselves: little liquidity, or a wide spread (audit B, finding 5).
    liquidity = 800;
    leaderTrades = [trade('BUY', 100, 0.5), ...leaderTrades];
    await copy.watch(LEADER);
    let o = await latest();
    assert.equal(o.status, 'refused'); assert.match(o.error, /liquidity \(\$800\) is under \$5,000/);
    liquidity = 20000;
    const tight = { asks: book.asks, best_ask: book.best_ask };
    Object.assign(book, { asks: [{ price: 0.6, size: 500 }], best_ask: 0.6 });
    leaderTrades = [trade('BUY', 100, 0.5), ...leaderTrades];
    await copy.watch(LEADER);
    o = await latest();
    assert.equal(o.status, 'refused'); assert.match(o.error, /more than 5¢ apart/);
    Object.assign(book, tight);
    assert.equal(sent.length, n, 'nothing sent');
    // Thin books: a market risk the user opts into for this trader, after accepting its notice. No bid or no ask: for no one.
    assert.match(copy.status().opt_ins.thin_books.notice, /more than 5¢ apart, or the market has under \$5,000 of liquidity.*a trader can set that price themselves/);
    await assert.rejects(copy.update(acct, follow.id, { thin_books: true }), e => e.code === 'not_accepted');
    assert.equal((await copy.update(acct, follow.id, { thin_books: true, accept_risks: true })).follow.thin_books, true);
    assert.equal((await copy.update(acct, follow.id, { label: 'thin ok' })).follow.thin_books, true, 'kept: accepted once, when it was turned on');
    liquidity = 800;
    leaderTrades = [trade('BUY', 100, 0.5), ...leaderTrades];
    await copy.watch(LEADER);
    o = await latest();
    assert.equal(o.status, 'filled', 'copied in the thin market'); assert.equal(sent.length, n + 1);
    const bid = book.best_bid;
    book.best_bid = 0;
    leaderTrades = [trade('BUY', 100, 0.5), ...leaderTrades];
    await copy.watch(LEADER);
    o = await latest();
    assert.equal(o.status, 'refused'); assert.match(o.error, /no bid or no ask/);
    book.best_bid = bid;
    // Turned off after the batch read the follow: the copy reads it again just before the check, and is refused.
    const ctx = desk.context;
    desk.context = async (...a) => { desk.context = ctx; await db.query('UPDATE polymarket_copy_follows SET thin_books = false WHERE id = $1', [follow.id]); return ctx(...a); };
    leaderTrades = [trade('BUY', 100, 0.5), ...leaderTrades];
    await copy.watch(LEADER);
    o = await latest();
    assert.equal(o.status, 'refused', 'the opt-out holds mid-batch'); assert.match(o.error, /liquidity \(\$800\) is under/);
    // Still on, but another setting changed since the batch read the follow: the waiver isn't combined with the older
    // settings, so the thin book is refused (the next batch copies by the new ones).
    await db.query('UPDATE polymarket_copy_follows SET thin_books = true WHERE id = $1', [follow.id]);
    desk.context = async (...a) => { desk.context = ctx; await db.query('UPDATE polymarket_copy_follows SET max_over_cents = max_over_cents + 1 WHERE id = $1', [follow.id]); return ctx(...a); };
    leaderTrades = [trade('BUY', 100, 0.5), ...leaderTrades];
    await copy.watch(LEADER);
    o = await latest();
    assert.equal(o.status, 'refused', 'not with the older limit'); assert.match(o.error, /liquidity \(\$800\) is under/);
    await db.query('UPDATE polymarket_copy_follows SET max_over_cents = max_over_cents - 1, thin_books = false WHERE id = $1', [follow.id]);
    // A save that read it on, written after another save turned it off, doesn't turn it back on without the notice.
    await db.query('UPDATE polymarket_copy_follows SET thin_books = true WHERE id = $1', [follow.id]);
    const q = db.query;
    db.query = async (sql, params) => {
      const r = await q.call(db, sql, params);
      if (/^SELECT \* FROM polymarket_copy_follows WHERE id = \$1 AND account_id/.test(sql)) { db.query = q; await q.call(db, 'UPDATE polymarket_copy_follows SET thin_books = false WHERE id = $1', [follow.id]); }
      return r;
    };
    try {
      await assert.rejects(copy.update(acct, follow.id, { label: 'stale save' }), e => e.code === 'changed');
    } finally { db.query = q; }
    assert.equal((await db.query('SELECT thin_books FROM polymarket_copy_follows WHERE id = $1', [follow.id])).rows[0].thin_books, false, 'still off');
    liquidity = 20000;
    assert.equal((await copy.update(acct, follow.id, { thin_books: false })).follow.thin_books, false);
    // A save that leaves a setting out doesn't put back what another save changed since it read the follow.
    const sells = (await db.query('SELECT follow_sells FROM polymarket_copy_follows WHERE id = $1', [follow.id])).rows[0].follow_sells;
    db.query = async (sql, params) => {
      const r = await q.call(db, sql, params);
      if (/^SELECT \* FROM polymarket_copy_follows WHERE id = \$1 AND account_id/.test(sql)) { db.query = q; await q.call(db, 'UPDATE polymarket_copy_follows SET follow_sells = NOT follow_sells WHERE id = $1', [follow.id]); }
      return r;
    };
    try {
      await assert.rejects(copy.update(acct, follow.id, { thin_books: true, accept_risks: true }), e => e.code === 'changed');
    } finally { db.query = q; }
    const { rows: [kept] } = await db.query('SELECT follow_sells, thin_books FROM polymarket_copy_follows WHERE id = $1', [follow.id]);
    assert.deepEqual([kept.follow_sells, kept.thin_books], [!sells, false], 'the other save kept; nothing of this one written');
    await db.query('UPDATE polymarket_copy_follows SET follow_sells = $2 WHERE id = $1', [follow.id, sells]);
    // A stop during a pass applies to the pass's next trade: each is copied with the follow as it is then.
    const ordersNow = async () => (await db.query('SELECT count(*)::int AS n FROM polymarket_copy_orders WHERE follow_id = $1', [follow.id])).rows[0].n;
    const before2 = await ordersNow();
    desk.context = async (...a) => { desk.context = ctx; await db.query(`UPDATE polymarket_copy_follows SET status = 'stopped' WHERE id = $1`, [follow.id]); return ctx(...a); };
    leaderTrades = [trade('BUY', 100, 0.5), trade('BUY', 100, 0.5, 1), ...leaderTrades];
    await copy.watch(LEADER);
    desk.context = ctx;
    assert.equal(await ordersNow(), before2 + 1, 'the first trade only: the stop holds for the second');
    await db.query(`UPDATE polymarket_copy_follows SET status = 'active' WHERE id = $1`, [follow.id]);
    // A failed read of the follow fails that trade's copy only, never the rest of the pass.
    const before3 = await ordersNow();
    const q3 = db.query;
    db.query = async (sql, ...a) => { if (/^SELECT \* FROM polymarket_copy_follows WHERE status = 'active' AND id/.test(sql)) { db.query = q3; throw new Error('read failed'); } return q3.call(db, sql, ...a); };
    leaderTrades = [trade('BUY', 100, 0.5), trade('BUY', 100, 0.5, 1), ...leaderTrades];
    try { await copy.watch(LEADER); } finally { db.query = q3; }
    assert.equal(await ordersNow(), before3 + 2, 'the other trade is still copied, and the unread one recorded as failed');
    const { rows: [unreadFollow] } = await db.query(`SELECT * FROM polymarket_copy_orders WHERE follow_id = $1 AND status = 'failed' ORDER BY created_at DESC LIMIT 1`, [follow.id]);
    assert.match(unreadFollow.error, /^Not copied: RektBull couldn't read your copy settings just before copying \(read failed\)\. Nothing was sent\.$/);
    // A page showing older settings than the follow has now can't save over them (or turn thin books on with them).
    const shown = (await copy.update(acct, follow.id, {})).follow;
    await assert.rejects(copy.update(acct, follow.id, { thin_books: true, accept_risks: true, max_over_cents: shown.max_over_cents + 1, seen: { ...shown, max_over_cents: shown.max_over_cents + 1 } }), e => e.code === 'changed');
    assert.equal((await copy.update(acct, follow.id, {})).follow.thin_books, false);
    // Thin books only from the wallet that authorised the Session Key, signed in now; turning them off, from any.
    await assert.rejects(copy.update({ ...acct, sw: '0x00000000000000000000000000000000000000aa' }, follow.id, { thin_books: true, accept_risks: true, seen: shown }), e => e.code === 'other_wallet');
    assert.equal((await copy.update(acct, follow.id, { thin_books: true, accept_risks: true, seen: shown })).follow.thin_books, true);
    // Another wallet signed in to the account can't copy more under them (a larger order, sales followed, a wider price
    // limit), but can copy less, and turn them off.
    const other = { ...acct, sw: '0x00000000000000000000000000000000000000aa' };
    const was = (await db.query('SELECT order_usd, follow_sells, max_over_cents FROM polymarket_copy_follows WHERE id = $1', [follow.id])).rows[0];
    for (const wider of [{ order_usd: Number(was.order_usd) + 1 }, { max_over_cents: Number(was.max_over_cents) + 1 }]) {
      await assert.rejects(copy.update(other, follow.id, wider), e => e.code === 'other_wallet' && /turned on by 0x[0-9a-f]{40}/.test(e.message), JSON.stringify(wider));
    }
    await assert.rejects(copy.update({ ...acct, sw: undefined }, follow.id, { order_usd: Number(was.order_usd) + 1 }), e => e.code === 'other_wallet');
    assert.equal(Number((await copy.update(other, follow.id, { order_usd: Number(was.order_usd) - 1 })).follow.order_usd), Number(was.order_usd) - 1);
    assert.equal(Number((await copy.update(acct, follow.id, { order_usd: Number(was.order_usd) })).follow.order_usd), Number(was.order_usd), 'the accepting wallet can');
    assert.equal((await copy.update(other, follow.id, { thin_books: false })).follow.thin_books, false);
    // The waiver is the choice of the wallet whose key copies: one accepted by another wallet (say, before that key was
    // authorised) doesn't apply to it.
    await db.query(`DELETE FROM polymarket_copy_orders WHERE created_at > now() - interval '1 hour'`); // room in the day's limit
    assert.equal((await copy.update(acct, follow.id, { thin_books: true, accept_risks: true })).follow.thin_books, true);
    assert.equal((await db.query('SELECT thin_books_by FROM polymarket_copy_follows WHERE id = $1', [follow.id])).rows[0].thin_books_by, acct.wallet);
    await db.query(`UPDATE polymarket_copy_follows SET thin_books_by = '0x00000000000000000000000000000000000000aa' WHERE id = $1`, [follow.id]);
    liquidity = 800;
    leaderTrades = [trade('BUY', 100, 0.5), ...leaderTrades];
    await copy.watch(LEADER);
    o = await latest();
    assert.equal(o.status, 'refused'); assert.match(o.error, /turned on by 0x0+aa, not 0x[0-9a-f]{40}, whose key copies/);
    await db.query('UPDATE polymarket_copy_follows SET thin_books_by = $2 WHERE id = $1', [follow.id, acct.wallet]);
    leaderTrades = [trade('BUY', 100, 0.5), ...leaderTrades];
    await copy.watch(LEADER);
    assert.equal((await latest()).status, 'filled', 'its own wallet\'s choice holds');
    liquidity = 20000;
    // A key stopped while a copy is being priced signs nothing.
    const { rows: [live] } = await db.query(`SELECT id FROM polymarket_sessions WHERE account_id = $1 AND status = 'active'`, [acct.id]);
    const sentBefore = sent.length;
    desk.context = async (...a) => { desk.context = ctx; await db.query(`UPDATE polymarket_sessions SET status = 'revoked' WHERE id = $1`, [live.id]); return ctx(...a); };
    leaderTrades = [trade('BUY', 100, 0.5), ...leaderTrades];
    await copy.watch(LEADER);
    o = await latest();
    assert.equal(o.status, 'refused'); assert.match(o.error, /Not sent: the key isn't active/);
    assert.equal(sent.length, sentBefore, 'nothing signed or sent');
    await db.query(`UPDATE polymarket_sessions SET status = 'active' WHERE id = $1`, [live.id]);
    assert.equal((await copy.update(acct, follow.id, { thin_books: false })).follow.thin_books, false);
    await db.query(`DELETE FROM polymarket_copy_orders WHERE created_at > now() - interval '1 hour'`); // so the checks below see only their own
    // Polymarket answers 'delayed' (a market's matching delay): it may still fill (audit B, finding 6).
    answer = () => ({ status: 'delayed', making: 0, taking: 0 });
    leaderTrades = [trade('BUY', 100, 0.5), ...leaderTrades];
    // A deep book never waits on the thin-book check's read of the follow (so a failed read can't drop it).
    const q0 = db.query; let reread = 0;
    db.query = (sql, ...a) => { if (/^SELECT \* FROM polymarket_copy_follows WHERE id = \$1 AND status = 'active'/.test(sql)) reread++; return q0.call(db, sql, ...a); };
    try { await copy.watch(LEADER); } finally { db.query = q0; }
    assert.equal(reread, 0);
    o = await latest();
    assert.equal(o.status, 'unknown'); assert.ok(o.unknown_at); assert.ok(o.order_hash);
    assert.equal(await auto.usedToday(sess.id), Number(o.amount_usd), 'counted at its full amount');
    // Read back by its hash: Polymarket shows it matched 50 shares at 52¢.
    const get = pm.http.get;
    pm.http.get = async (url, opts) => (url.endsWith(`/data/order/${o.order_hash}`) ? { status: 200, data: { id: o.order_hash, status: 'MATCHED', size_matched: '50', price: '0.52', side: 'BUY' } } : get(url, opts));
    await db.query(`UPDATE polymarket_copy_orders SET unknown_at = now() - interval '2 minutes' WHERE id = $1`, [o.id]);
    await auto.reconcile();
    pm.http.get = get;
    const { rows: [r] } = await db.query('SELECT * FROM polymarket_copy_orders WHERE id = $1', [o.id]);
    assert.equal(r.status, 'filled'); assert.equal(Number(r.filled_shares), 50); assert.equal(Number(r.filled_usd), 26);
    assert.equal(await auto.usedToday(sess.id), 26, 'counted at what filled');
    // One Polymarket never heard of, an hour on, was never placed.
    await db.query(`UPDATE polymarket_copy_orders SET status = 'unknown', unknown_at = now() - interval '2 hours', filled_usd = NULL WHERE id = $1`, [o.id]);
    await auto.reconcile();
    const { rows: [gone] } = await db.query('SELECT * FROM polymarket_copy_orders WHERE id = $1', [o.id]);
    assert.equal(gone.status, 'failed'); assert.match(gone.error, /never placed/);
    // Cleared, so the shares below are only the earlier copies'.
    await db.query(`DELETE FROM polymarket_copy_orders WHERE created_at > now() - interval '1 hour'`);
    answer = () => ({ status: 'matched', making: 30e6, taking: 48e6 });
  });

  await t.test('a buy from a blocked country is skipped, but a sale still follows the trader, in proportion, of only what copying bought', async () => {
    await db.query(`UPDATE polymarket_sessions SET country = 'US' WHERE id = $1`, [sess.id]);
    leaderTrades = [trade('BUY', 100, 0.5), ...leaderTrades];
    const n = sent.length;
    await copy.watch(LEADER);
    const { rows: [blocked] } = await db.query(`SELECT * FROM polymarket_copy_orders ORDER BY created_at DESC LIMIT 1`);
    assert.equal(blocked.status, 'skipped'); assert.match(blocked.error, /isn't offered in US/);
    assert.equal(sent.length, n);
    // Copying bought 76 + 48 = 124 shares; the user holds 200 (some bought by hand). The trader sells half of theirs.
    positions.set(WALLET.toLowerCase(), 200);
    positions.set(LEADER, 300);
    answer = b => ({ status: 'matched', making: Number(b.order.makerAmount), taking: Math.round(Number(b.order.makerAmount) * 0.5) });
    // The key can't be read just before the sale is signed (a stop may have just landed): nothing is sold, and the user
    // is told to sell it themselves.
    const q0 = db.query; const tx0 = db.holdTx; const before = sent.length;
    db.holdTx = fn => tx0(async (c, alive) => { // the key's last read, in the transaction that holds it while the order is sent
      const own = Object.prototype.hasOwnProperty.call(c, 'query'); const q = c.query;
      c.query = function (sql, ...a) {
        if (String(sql).startsWith('SELECT * FROM polymarket_sessions WHERE id = $1 FOR SHARE')) { db.holdTx = tx0; return Promise.reject(new Error('connection lost')); }
        return q.call(this, sql, ...a);
      };
      try { return await fn(c, alive); } finally { if (own) c.query = q; else delete c.query; }
    });
    leaderTrades = [trade('SELL', 300, 0.5), ...leaderTrades];
    try { await copy.watch(LEADER); } finally { db.holdTx = tx0; }
    assert.equal(sent.length, before, 'nothing signed or sent');
    const { rows: [unread] } = await db.query(`SELECT * FROM polymarket_copy_orders WHERE side = 'SELL' ORDER BY created_at DESC LIMIT 1`);
    assert.equal(unread.status, 'failed'); assert.match(unread.error, /couldn't read your key just before selling \(connection lost\): nothing was sold yet\. RektBull tries again while the trader's sale is recent/);
    assert.ok(unread.retry_at, 'tried again (#216 review: a hold that can\'t be started)');
    assert.equal(await copy.copiedShares(follow.id, ASSET), 124, 'a sale never sent sells nothing');
    // The follow can't be read just before the sale is copied: the signal is already recorded, so no later pass copies
    // it; nothing is sold, and the user is told to sell it themselves.
    const q1 = db.query; const before1 = sent.length;
    db.query = function (sql, ...a) {
      if (/^SELECT \* FROM polymarket_copy_follows WHERE status = 'active' AND id/.test(sql)) { db.query = q1; return Promise.reject(new Error('connection lost')); }
      return q1.call(this, sql, ...a);
    };
    leaderTrades = [trade('SELL', 300, 0.5), ...leaderTrades];
    try { await copy.watch(LEADER); } finally { db.query = q1; }
    assert.equal(sent.length, before1, 'nothing signed or sent');
    const { rows: [unreadSell] } = await db.query(`SELECT * FROM polymarket_copy_orders WHERE side = 'SELL' ORDER BY created_at DESC LIMIT 1`);
    assert.equal(unreadSell.status, 'failed'); assert.match(unreadSell.error, /The trader sold, but RektBull couldn't read your copy settings just before selling \(connection lost\): nothing was sold yet\. RektBull tries again while the trader's sale is recent/);
    assert.equal(await copy.copiedShares(follow.id, ASSET), 124, 'a sale never sent sells nothing');
    // The book is thin and the thin-books choice can't be read: nothing is sold, and the user is told to sell it.
    await db.query(`UPDATE polymarket_copy_follows SET thin_books = true, thin_books_by = $2 WHERE id = $1`, [follow.id, acct.wallet]);
    liquidity = 800;
    db.query = function (sql, ...a) {
      if (String(sql).startsWith('SELECT * FROM polymarket_copy_follows WHERE id = $1 AND status')) { db.query = q0; return Promise.reject(new Error('connection lost')); }
      return q0.call(this, sql, ...a);
    };
    leaderTrades = [trade('SELL', 300, 0.5), ...leaderTrades];
    try { await copy.watch(LEADER); } finally { db.query = q0; }
    assert.equal(sent.length, before, 'nothing signed or sent');
    const { rows: [thinUnread] } = await db.query(`SELECT * FROM polymarket_copy_orders WHERE side = 'SELL' ORDER BY created_at DESC LIMIT 1`);
    assert.equal(thinUnread.status, 'failed'); assert.match(thinUnread.error, /thin-books choice couldn't be read \(connection lost\) and the book is thin: nothing was sold yet\. RektBull tries again while the trader's sale is recent/);
    liquidity = 20000;
    await db.query(`UPDATE polymarket_copy_follows SET thin_books = false, thin_books_by = NULL WHERE id = $1`, [follow.id]);
    leaderTrades = [trade('SELL', 300, 0.5), ...leaderTrades];
    await copy.watch(LEADER);
    const s = sent.at(-1);
    assert.equal(s.order.side, 'SELL'); assert.equal(s.order.builder, '0x' + 'bb'.repeat(32));
    assert.equal(Number(s.order.makerAmount), 62e6, 'half of the 124 copying bought, not of the 200 held');
    assert.equal(await copy.copiedShares(follow.id, ASSET), 62);
    // The trader sells out: the rest of what copying bought goes too, never the user's own 76. The Data API still shows
    // their 300 (it hasn't indexed the sale yet); Polygon shows none: all of it, not half (#203 review).
    positions.set(LEADER, 300);
    chainShares.set(LEADER, 0);
    positions.set(WALLET.toLowerCase(), 138);
    leaderTrades = [trade('SELL', 300, 0.5), ...leaderTrades];
    try { await copy.watch(LEADER); } finally { chainShares.clear(); positions.set(LEADER, 0); }
    assert.equal(Number(sent.at(-1).order.makerAmount), 62e6);
    assert.equal(await copy.copiedShares(follow.id, ASSET), 0);
    // Nothing more copied: the next sale isn't followed.
    const m = sent.length;
    leaderTrades = [trade('SELL', 10, 0.5), ...leaderTrades];
    await copy.watch(LEADER);
    assert.equal(sent.length, m);
  });

  await t.test('a sale whose outcome isn\'t known yet counts as sold; a copied buy still being checked is reported, not dropped', async () => {
    const ins = (side, status, filled, shares) => db.query(
      `INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, side, asset_id, status, filled_usd, filled_shares, shares) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [crypto.randomUUID(), acct.id, follow.id, sess.id, side, ASSET, status, filled == null ? null : filled / 2, filled, shares]);
    const { rows: [{ since }] } = await db.query('SELECT clock_timestamp() AS since'); // only this test's rows are cleared
    // Copying bought 40; a sale of 30 got no clear answer, so it may have sold them. The user holds 100 (60 their own).
    await ins('BUY', 'filled', 40, null);
    await ins('SELL', 'unknown', null, 30);
    assert.equal(await copy.copiedShares(follow.id, ASSET), 10, 'the unknown sale is counted as sold in full');
    positions.set(WALLET.toLowerCase(), 100);
    positions.set(LEADER, 0);
    leaderTrades = [trade('SELL', 300, 0.5), ...leaderTrades];
    await copy.watch(LEADER);
    assert.equal(sent.at(-1).order.side, 'SELL');
    assert.equal(Number(sent.at(-1).order.makerAmount), 10e6, 'only the 10 not already being sold, never the user\'s own');
    await db.query(`DELETE FROM polymarket_copy_orders WHERE follow_id = $1 AND created_at >= $2`, [follow.id, since]);
    // A copied buy is still being read back when the trader sells: nothing is sold, and the user is told why.
    await ins('BUY', 'unknown', null, null);
    const n = sent.length;
    leaderTrades = [trade('SELL', 300, 0.5), ...leaderTrades];
    await copy.watch(LEADER);
    assert.equal(sent.length, n);
    const { rows: [o] } = await db.query(`SELECT * FROM polymarket_copy_orders WHERE side = 'SELL' ORDER BY created_at DESC LIMIT 1`);
    assert.equal(o.status, 'skipped'); assert.match(o.error, /still being checked with Polymarket: nothing was sold/);
    await db.query(`DELETE FROM polymarket_copy_orders WHERE follow_id = $1 AND created_at >= $2`, [follow.id, since]);
    // Sales left 'sending' when the service stopped mid-send hold their shares only until they're known: one never signed
    // was never sent (its shares are free again, and it's left due for a try again, #228 review); one signed is read back
    // from Polymarket like any other.
    await ins('BUY', 'filled', 40, null);
    const stuck = async hash => (await db.query(
      `INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, side, asset_id, status, shares, order_hash, created_at)
       VALUES ($1, $2, $3, $4, 'SELL', $5, 'sending', 20, $6, now() - interval '20 minutes') RETURNING id`,
      [crypto.randomUUID(), acct.id, follow.id, sess.id, ASSET, hash])).rows[0].id;
    const unsigned = await stuck(null);
    const signed = await stuck('0x' + 'ab'.repeat(32));
    assert.equal(await copy.copiedShares(follow.id, ASSET), 0, 'both held while they aren\'t known');
    await auto.reconcile();
    const st = async id => (await db.query('SELECT status, error FROM polymarket_copy_orders WHERE id = $1', [id])).rows[0];
    assert.equal((await st(unsigned)).status, 'failed'); assert.match((await st(unsigned)).error, /stopped before selling it: nothing was sold yet/);
    assert.equal((await st(signed)).status, 'unknown', 'read back by its hash, and held until then');
    assert.equal(await copy.copiedShares(follow.id, ASSET), 20);
    await db.query(`DELETE FROM polymarket_copy_orders WHERE follow_id = $1 AND (created_at >= $2 OR id IN ($3, $4))`, [follow.id, since, unsigned, signed]);
    // A sale Polymarket answered, but whose result couldn't be recorded: unknown (its shares held), never failed.
    await ins('BUY', 'filled', 40, null);
    const q = db.query;
    let broke = false;
    db.query = (text, params) => {
      if (!broke && /SET status = \$2, clob_order_id/.test(text) && params?.[1] === 'filled') { broke = true; return Promise.reject(new Error('connection terminated')); }
      return q.call(db, text, params);
    };
    try {
      leaderTrades = [trade('SELL', 300, 0.5), ...leaderTrades];
      await copy.watch(LEADER);
    } finally { db.query = q; }
    assert.ok(broke, 'the recording failed once');
    const { rows: [lost] } = await db.query(`SELECT * FROM polymarket_copy_orders WHERE side = 'SELL' ORDER BY created_at DESC LIMIT 1`);
    assert.equal(lost.status, 'unknown'); assert.match(lost.error, /couldn't be recorded/); assert.ok(lost.order_hash);
    assert.equal(await copy.copiedShares(follow.id, ASSET), 0, 'its shares stay held until it\'s read back');
    await db.query(`DELETE FROM polymarket_copy_orders WHERE follow_id = $1 AND created_at >= $2`, [follow.id, since]);
  });

  await t.test('a copied sale counts only what copying bought in this Deposit Wallet (OPEN_ITEMS 9)', async () => {
    const { rows: [{ since }] } = await db.query('SELECT clock_timestamp() AS since');
    // An earlier Session Key, on another Deposit Wallet, whose copies bought 40 there.
    const { rows: [old] } = await db.query(
      `INSERT INTO polymarket_sessions (id, account_id, signer, wallet, session_signer, valid_until, stop_at, max_order_usd, max_day_usd, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 40, 70, 'revoked') RETURNING id`,
      [crypto.randomUUID(), acct.id, acct.wallet, '0x' + '77'.repeat(20), sessionKey.address.toLowerCase(), Math.floor(Date.now() / 1000) + 170 * 86400, later]);
    await db.query(`INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, side, asset_id, status, filled_usd, filled_shares) VALUES ($1, $2, $3, $4, 'BUY', $5, 'filled', 20, 40)`,
      [crypto.randomUUID(), acct.id, follow.id, old.id, ASSET]);
    assert.equal(await copy.copiedShares(follow.id, ASSET), 40, 'across wallets: 40');
    assert.equal(await copy.copiedShares(follow.id, ASSET, sess.wallet), 0, 'in this Deposit Wallet: none');
    // This wallet holds 100 of its own: the trader's sale sells none of them.
    positions.set(WALLET.toLowerCase(), 100);
    positions.set(LEADER, 0);
    const n = sent.length;
    leaderTrades = [trade('SELL', 300, 0.5), ...leaderTrades];
    await copy.watch(LEADER);
    assert.equal(sent.length, n, 'nothing sold from the new wallet');
    await db.query(`DELETE FROM polymarket_copy_orders WHERE follow_id = $1 AND created_at >= $2`, [follow.id, since]);
    await db.query(`DELETE FROM polymarket_copy_orders WHERE session_id = $1`, [old.id]);
    await db.query(`DELETE FROM polymarket_sessions WHERE id = $1`, [old.id]);
  });

  await t.test('shares copying bought that the user sold by hand stop being copying\'s to sell (OPEN_ITEMS 9)', async () => {
    const { rows: [{ since }] } = await db.query('SELECT clock_timestamp() AS since');
    // Earlier tests' copies of this outcome are set aside: this one's trades are the wallet's whole history in it.
    await db.query(`UPDATE polymarket_copy_orders SET asset_id = asset_id || ':aside' WHERE follow_id = $1 AND asset_id = $2`, [follow.id, ASSET]);
    // Copying's last buy, of 40, is the newest (this test's clock: its trades are seconds after it, `at(n)`).
    const { rows: [{ t0 }] } = await db.query(`INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, side, asset_id, status, filled_usd, filled_shares)
      VALUES ($1, $2, $3, $4, 'BUY', $5, 'filled', 20, 40) RETURNING extract(epoch from created_at)::float AS t0`, [crypto.randomUUID(), acct.id, follow.id, sess.id, ASSET]);
    const ago = n => Math.ceil(t0) + (10 - n); // ago(9) is the copied buy's own fill, ago(2) the latest
    // The user then sold those 40 by hand and bought 40 again by hand; they hold 100.
    const w = WALLET.toLowerCase();
    walletTrades.set(w, [
      { side: 'BUY', token_id: ASSET, size: 40, price: 0.5, timestamp: ago(2), transaction_hash: '0x' + 'a2'.repeat(32) },
      { side: 'SELL', token_id: ASSET, size: 40, price: 0.5, timestamp: ago(5), transaction_hash: '0x' + 'a1'.repeat(32) },
      { side: 'BUY', token_id: ASSET, size: 40, price: 0.5, timestamp: ago(9), transaction_hash: '0x' + 'a0'.repeat(32) }, // the copied buy itself
    ]);
    positions.set(w, 100);
    positions.set(LEADER, 0);
    try {
      const n = sent.length;
      leaderTrades = [trade('SELL', 300, 0.5), ...leaderTrades];
      await copy.watch(LEADER);
      assert.equal(sent.length, n, 'none of the user\'s 100 sold');
      const { rows: [o] } = await db.query(`SELECT * FROM polymarket_copy_orders WHERE side = 'SELL' ORDER BY created_at DESC LIMIT 1`);
      assert.equal(o.status, 'skipped'); assert.match(o.error, /you sold what copying bought for them yourself since/);
      // Polymarket's positions leaving the outcome out (a lag, a partial list) doesn't skip the hand sales (#214 review):
      // still none sold.
      positions.set(w, 0);
      leaderTrades = [trade('SELL', 300, 0.5), ...leaderTrades];
      await copy.watch(LEADER);
      assert.equal(sent.length, n, 'none sold with the outcome missing from the positions either');
      const { rows: [o2] } = await db.query(`SELECT * FROM polymarket_copy_orders WHERE side = 'SELL' ORDER BY created_at DESC LIMIT 1`);
      assert.match(o2.error, /you sold what copying bought for them yourself since/);
      positions.set(w, 100);
      // Sold 20 by hand: copying's claim is the other 20; then copying sold 15 of them (its fill, at ago(1), isn't
      // counted as the user's), leaving 5.
      const handTrades = [
        { side: 'BUY', token_id: ASSET, size: 20, price: 0.5, timestamp: ago(2), transaction_hash: '0x' + 'b2'.repeat(32) },
        { side: 'SELL', token_id: ASSET, size: 20, price: 0.5, timestamp: ago(5), transaction_hash: '0x' + 'b1'.repeat(32) },
        { side: 'SELL', token_id: 'another', size: 99, price: 0.5, timestamp: ago(4), transaction_hash: '0x' + 'b0'.repeat(32) },
      ];
      walletTrades.set(w, handTrades);
      assert.equal((await copy._claims(ASSET, w)).get(follow.id), 20, '40 less the 20 by hand; another outcome not counted');
      walletTrades.set(w, [{ side: 'SELL', token_id: ASSET, size: 15, price: 0.5, timestamp: ago(1), transaction_hash: '0x' + 'b3'.repeat(32) }, ...handTrades]);
      const at = n => `to_timestamp(${ago(n)})`;
      const sale = async (status, n) => (await db.query(`INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, side, asset_id, status, shares, filled_shares, created_at)
        VALUES ($1, $2, $3, $4, 'SELL', $5, $6, 15, $7, ${at(n)}) RETURNING id`, [crypto.randomUUID(), acct.id, follow.id, sess.id, ASSET, status, status === 'filled' ? 15 : null])).rows[0].id;
      // A copied sale still unresolved isn't counted as copying's: the wallet's sale at ago(1) is the user's, lowering the
      // claim (never raising it, #214 review): 20 less 15.
      const open = await sale('sending', 3);
      assert.equal((await copy._claims(ASSET, w)).get(follow.id), 5);
      await db.query('DELETE FROM polymarket_copy_orders WHERE id = $1', [open]);
      const done = await sale('filled', 3);
      assert.equal((await copy._claims(ASSET, w)).get(follow.id), 5, '20, less copying\'s own 15');
      await db.query('DELETE FROM polymarket_copy_orders WHERE id = $1', [done]);
      // A trades read that can't finish: nothing sold, the user told.
      const pmTrades = pm.trades;
      pm.trades = async user => (String(user).toLowerCase() === w ? Promise.reject(new Error('timeout')) : pmTrades(user));
      try {
        leaderTrades = [trade('SELL', 300, 0.5), ...leaderTrades];
        await copy.watch(LEADER);
      } finally { pm.trades = pmTrades; }
      const { rows: [failed] } = await db.query(`SELECT * FROM polymarket_copy_orders WHERE side = 'SELL' ORDER BY created_at DESC LIMIT 1`);
      assert.equal(failed.status, 'failed'); assert.match(failed.error, /positions or trades couldn't be read from Polymarket \(timeout\)/);
    } finally {
      walletTrades.clear();
      await db.query(`DELETE FROM polymarket_copy_orders WHERE follow_id = $1 AND created_at >= $2`, [follow.id, since]);
      await db.query(`UPDATE polymarket_copy_orders SET asset_id = $2 WHERE follow_id = $1 AND asset_id = $2 || ':aside'`, [follow.id, ASSET]);
    }
  });

  await t.test('a hand sale counts once across follows, and only against what copying held then (#214 review)', async () => {
    const X = 'replay-' + crypto.randomUUID();
    const w = WALLET.toLowerCase();
    const { rows: [other] } = await db.query(`INSERT INTO polymarket_copy_follows (id, account_id, leader, order_usd, automatic) VALUES ($1, $2, $3, 5, true) RETURNING id`,
      [crypto.randomUUID(), acct.id, '0x' + '5e'.repeat(20)]);
    const { rows: [{ t0 }] } = await db.query('SELECT floor(extract(epoch from clock_timestamp()))::bigint AS t0');
    const T = n => Number(t0) - 100 + n;
    const buy = (f, n, at, signed = at) => db.query(`INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, side, asset_id, status, filled_usd, filled_shares, created_at, signed_at)
      VALUES ($1, $2, $3, $4, 'BUY', $5, 'filled', 1, $6, to_timestamp($7), to_timestamp($8))`, [crypto.randomUUID(), acct.id, f, sess.id, X, n, T(at), T(signed)]);
    const sell = (n, at) => ({ side: 'SELL', token_id: X, size: n, price: 0.5, timestamp: T(at), transaction_hash: '0x' + crypto.randomBytes(32).toString('hex') });
    try {
      // Two follows each bought 40; the user sold 40 by hand: 20 is left to each, not none to either.
      await buy(follow.id, 40, 1); await buy(other.id, 40, 2);
      walletTrades.set(w, [sell(40, 10)]);
      let c = await copy._claims(X, w);
      assert.deepEqual([c.get(follow.id), c.get(other.id)], [20, 20]);
      // The user sold all 80 they held (40 of their own, 40 copied, on this follow alone now); copying then bought 40 more:
      // those 40 are copying's, and the earlier sale isn't taken off them.
      await db.query('DELETE FROM polymarket_copy_orders WHERE asset_id = $1', [X]);
      await buy(follow.id, 40, 1);
      walletTrades.set(w, [sell(80, 10)]);
      await buy(follow.id, 40, 20);
      c = await copy._claims(X, w);
      assert.equal(c.get(follow.id), 40);
      // The same when the new buy was recorded before that sale but signed and posted after it: it's placed when signed.
      await db.query(`DELETE FROM polymarket_copy_orders WHERE asset_id = $1 AND created_at = to_timestamp($2)`, [X, T(20)]);
      await buy(follow.id, 40, 5, 20);
      assert.equal((await copy._claims(X, w)).get(follow.id), 40, 'recorded at 5, signed at 20, after the sale at 10');
      // Copying's sale is the user's only beyond what copying sold: its fill isn't counted twice.
      await db.query(`INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, side, asset_id, status, shares, filled_shares, created_at)
        VALUES ($1, $2, $3, $4, 'SELL', $5, 'filled', 10, 10, to_timestamp($6))`, [crypto.randomUUID(), acct.id, follow.id, sess.id, X, T(30)]);
      walletTrades.set(w, [sell(10, 30), sell(80, 10)]);
      assert.equal((await copy._claims(X, w)).get(follow.id), 30);
      // A later hand sale of 30 takes the rest.
      walletTrades.set(w, [sell(30, 40), sell(10, 30), sell(80, 10)]);
      assert.equal((await copy._claims(X, w)).get(follow.id), 0);
    } finally {
      walletTrades.clear();
      await db.query('DELETE FROM polymarket_copy_orders WHERE asset_id = $1', [X]);
      await db.query('DELETE FROM polymarket_copy_follows WHERE id = $1', [other.id]);
    }
  });

  await t.test('a sale below the trader\'s price minus the limit isn\'t sent', async () => {
    await db.query(`INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, side, asset_id, status, filled_usd, filled_shares) VALUES ($1, $2, $3, $4, 'BUY', $5, 'filled', 10, 20)`,
      [crypto.randomUUID(), acct.id, follow.id, sess.id, ASSET]);
    positions.set(WALLET.toLowerCase(), 20);
    positions.set(LEADER, 0);
    const n = sent.length;
    leaderTrades = [trade('SELL', 50, 0.58), ...leaderTrades]; // the bids are 50¢, under 58¢ − 3¢
    await copy.watch(LEADER);
    const { rows: [o] } = await db.query(`SELECT * FROM polymarket_copy_orders ORDER BY created_at DESC LIMIT 1`);
    assert.equal(o.status, 'refused'); assert.match(o.error, /nothing was sold/);
    assert.equal(sent.length, n);
  });

  await t.test('a copied sale that failed on a read is tried again while the trader\'s sale is recent, and only then (OPEN_ITEMS 9)', async () => {
    const w = WALLET.toLowerCase();
    const answer0 = answer; const positionsFor0 = markets.positionsFor;
    answer = b => ({ status: 'matched', making: Number(b.order.makerAmount), taking: Math.round(Number(b.order.makerAmount) * 0.5) });
    let failing = true;
    markets.positionsFor = async (who, o) => (failing && who.toLowerCase() === w ? Promise.reject(new Error('timeout')) : positionsFor0(who, o));
    positions.set(w, 1000);
    positions.set(LEADER, 0); // the trader sold all theirs: copying sells all it bought
    const row = async tx => (await db.query(`SELECT o.* FROM polymarket_copy_orders o JOIN polymarket_copy_signals s ON s.id = o.signal_id WHERE s.tx_hash = $1 AND o.follow_id = $2`, [tx, follow.id])).rows[0];
    try {
      const copied = await copy.copiedShares(follow.id, ASSET, sess.wallet);
      assert.ok(copied >= 5, `copying holds ${copied}`);
      // Positions can't be read: nothing sold, the user told it's tried again, and when.
      const t1 = trade('SELL', 50, 0.5);
      leaderTrades = [t1, ...leaderTrades];
      const n = sent.length;
      await copy.watch(LEADER);
      const failed = await row(t1.transaction_hash);
      assert.equal(failed.status, 'failed'); assert.match(failed.error, /couldn't be read from Polymarket \(timeout\): nothing was sold yet\. RektBull tries again/);
      assert.ok(failed.retry_at, 'due to be tried again');
      assert.equal(sent.length, n);
      // Not before it's due.
      failing = false;
      assert.equal(await copy.retrySales(LEADER), 0);
      assert.equal(sent.length, n, 'not tried before its time');
      // Due: the trade pass tries it again, with the same checks, and it's sold, as the same copy order.
      await db.query(`UPDATE polymarket_copy_orders SET retry_at = now() - interval '1 second' WHERE id = $1`, [failed.id]);
      await copy.tick();
      assert.equal(sent.length, n + 1, 'sold on the try again');
      const sold = await row(t1.transaction_hash);
      assert.equal(sold.id, failed.id, 'the same copy order');
      assert.equal(sold.status, 'filled'); assert.equal(sold.retry_at, null);
      assert.equal(sent.at(-1).order.side, 'SELL');
      assert.equal(await copy.retrySales(LEADER), 0, 'filled: never tried again');

      // Copying holds more again. A failed sale, then the trader trades that outcome again: not tried any more (the later
      // trade is copied in its own order, never after a sale that came before it).
      await db.query(`INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, side, asset_id, status, filled_usd, filled_shares) VALUES ($1, $2, $3, $4, 'BUY', $5, 'filled', 10, 20)`,
        [crypto.randomUUID(), acct.id, follow.id, sess.id, ASSET]);
      failing = true;
      const t2 = trade('SELL', 50, 0.5);
      leaderTrades = [t2, ...leaderTrades];
      await copy.watch(LEADER);
      failing = false;
      const f2 = await row(t2.transaction_hash);
      assert.equal(f2.status, 'failed');
      await db.query(`UPDATE polymarket_copy_orders SET retry_at = now() - interval '1 second' WHERE id = $1`, [f2.id]);
      const { rows: [later] } = await db.query(
        `INSERT INTO polymarket_copy_signals (leader, side, token_id, slug, price, shares, usd, traded_at, tx_hash, via) VALUES ($1, 'BUY', $2, 'alpha', 0.5, 1, 0.5, $3, $4, 'poll') RETURNING id`,
        [LEADER, ASSET, now(), '0x' + 'ee'.repeat(32)]);
      assert.equal(await copy.retrySales(LEADER), 0, 'the trader has traded that outcome since');
      assert.equal(sent.length, n + 1);
      await db.query('DELETE FROM polymarket_copy_signals WHERE id = $1', [later.id]);
      // Nor once the trader's sale is too old to copy.
      await db.query(`UPDATE polymarket_copy_signals SET traded_at = traded_at - 3600 WHERE id = $1`, [f2.signal_id]);
      assert.equal(await copy.retrySales(LEADER), 0, 'too old');
      assert.equal(sent.length, n + 1);
      await db.query(`UPDATE polymarket_copy_signals SET traded_at = traded_at + 3600 WHERE id = $1`, [f2.signal_id]);
      // Within its time and with nothing since, it's tried again; a stopped follow ends the trying.
      await db.query(`UPDATE polymarket_copy_follows SET status = 'stopped' WHERE id = $1`, [follow.id]);
      assert.equal(await copy.retrySales(LEADER), 0);
      assert.equal((await row(t2.transaction_hash)).retry_at, null, 'a stopped follow isn\'t tried again');
      await db.query(`UPDATE polymarket_copy_follows SET status = 'active' WHERE id = $1`, [follow.id]);
      // "Since" is by when the trades were made, not when RektBull found them (#220 review): an older trade of the
      // trader's found after the failed sale doesn't stop it being tried again...
      const { rows: [{ traded_at: at2 }] } = await db.query('SELECT traded_at FROM polymarket_copy_signals WHERE id = $1', [f2.signal_id]);
      const { rows: [older] } = await db.query(
        `INSERT INTO polymarket_copy_signals (leader, side, token_id, slug, price, shares, usd, traded_at, tx_hash, via) VALUES ($1, 'BUY', $2, 'alpha', 0.5, 1, 0.5, $3, $4, 'poll') RETURNING id`,
        [LEADER, ASSET, Number(at2) - 10, '0x' + 'ef'.repeat(32)]);
      assert.ok(Number(older.id) > Number(f2.signal_id), 'found after the sale');
      await db.query(`UPDATE polymarket_copy_orders SET retry_at = now() - interval '1 second' WHERE id = $1`, [f2.id]);
      assert.equal(await copy.retrySales(LEADER), 1, 'an older trade found later doesn\'t count as since');
      assert.equal(sent.length, n + 2, 'sold on the try again');
      assert.equal((await row(t2.transaction_hash)).status, 'filled');
      // ...and a failed sale found after a later trade of theirs (here, the one found first) isn't tried again, nor does
      // it take a place in the trade pass's batch of traders to try again.
      await db.query(`INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, side, asset_id, status, filled_usd, filled_shares) VALUES ($1, $2, $3, $4, 'BUY', $5, 'filled', 10, 20)`,
        [crypto.randomUUID(), acct.id, follow.id, sess.id, ASSET]);
      const { rows: [newer] } = await db.query(
        `INSERT INTO polymarket_copy_signals (leader, side, token_id, slug, price, shares, usd, traded_at, tx_hash, via) VALUES ($1, 'BUY', $2, 'alpha', 0.5, 1, 0.5, $3, $4, 'fill') RETURNING id`,
        [LEADER, ASSET, now(), '0x' + 'f0'.repeat(32)]);
      failing = true;
      const t3 = trade('SELL', 50, 0.5);
      leaderTrades = [t3, ...leaderTrades];
      await copy.watch(LEADER);
      failing = false;
      const f3 = await row(t3.transaction_hash);
      assert.equal(f3.status, 'failed');
      await db.query(`UPDATE polymarket_copy_signals SET traded_at = $2 WHERE id = $1`, [f3.signal_id, now() - 5]);
      assert.ok(Number(f3.signal_id) > Number(newer.id), 'found after the later trade');
      await db.query(`UPDATE polymarket_copy_orders SET retry_at = now() - interval '1 second' WHERE id = $1`, [f3.id]);
      assert.equal(await copy.retrySales(LEADER), 0, 'a later trade found first counts as since');
      await copy.tick();
      assert.equal(sent.length, n + 2, 'never sold after the trade that came after it');
      await db.query('DELETE FROM polymarket_copy_signals WHERE id = ANY($1)', [[older.id, newer.id]]);
      await db.query(`UPDATE polymarket_copy_orders SET retry_at = NULL WHERE id = $1`, [f3.id]);
    } finally {
      answer = answer0; markets.positionsFor = positionsFor0;
    }
  });

  await t.test('a copied sale a stopped service left mid-send, nothing signed, is tried again under the trader\'s lease; the stopped try writes nothing; the page says whether it\'s tried again (#220 review)', async () => {
    const { rows: [{ since }] } = await db.query('SELECT clock_timestamp() AS since');
    const answer0 = answer; const sendAsSession0 = auto.sendAsSession;
    answer = b => ({ status: 'matched', making: Number(b.order.makerAmount), taking: Math.round(Number(b.order.makerAmount) * 0.5) });
    const sigs = [];
    try {
      await db.query(`INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, side, asset_id, status, filled_usd, filled_shares) VALUES ($1, $2, $3, $4, 'BUY', $5, 'filled', 10, 20)`,
        [crypto.randomUUID(), acct.id, follow.id, sess.id, ASSET]);
      positions.set(WALLET.toLowerCase(), 20);
      positions.set(LEADER, 0);
      const signal = async (side, ago = 0) => {
        const { rows: [g] } = await db.query(
          `INSERT INTO polymarket_copy_signals (leader, side, token_id, slug, outcome, price, shares, usd, traded_at, tx_hash, via) VALUES ($1, $2, $3, 'alpha', 'Yes', 0.5, 50, 25, $4, $5, 'poll') RETURNING *`,
          [LEADER, side, ASSET, now() - ago, '0x' + crypto.randomBytes(32).toString('hex')]);
        sigs.push(g.id); return g;
      };
      const get = async id => (await db.query('SELECT * FROM polymarket_copy_orders WHERE id = $1', [id])).rows[0];
      // The trader sold; the copy was recorded, then the service stopped before its hash was kept (nothing signed).
      const sig = await signal('SELL');
      const { rows: [stale] } = await db.query(
        `INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, signal_id, side, market, asset_id, outcome, shares, status, attempt, created_at)
         VALUES ($1, $2, $3, $4, $5, 'SELL', 'alpha', $6, 'Yes', 20, 'sending', $7, now() - interval '20 seconds') RETURNING *`,
        [crypto.randomUUID(), acct.id, follow.id, sess.id, sig.id, ASSET, crypto.randomUUID()]);
      const n = sent.length;
      // Within one lease, its sender may still be at it: left alone.
      await copy.tick();
      assert.equal((await get(stale.id)).status, 'sending', 'not taken from a sender that may still hold the lease');
      assert.equal(sent.length, n);
      // Past one lease: taken from no sender that could still post. Not by a pass without the trader's lease.
      await db.query(`UPDATE polymarket_copy_orders SET created_at = now() - interval '2 minutes' WHERE id = $1`, [stale.id]);
      assert.equal(await copy.retrySales(LEADER), 0);
      assert.equal((await get(stale.id)).status, 'sending', 'only under the trader\'s lease');
      // The trade pass, under it: tried again at once, as the same copy order, and sold.
      await copy.tick();
      assert.equal(sent.length, n + 1, 'sold on the try again');
      assert.equal(sent.at(-1).order.side, 'SELL');
      const sold = await get(stale.id);
      assert.equal(sold.status, 'filled'); assert.equal(sold.retry_at, null); assert.ok(sold.order_hash);
      assert.notEqual(sold.attempt, stale.attempt, 'a new try');
      // The stopped try, if it ever got going again: what it records lands nowhere.
      assert.deepEqual(await copy._finish(stale, 'failed', { error: 'late' }), { superseded: true });
      assert.equal((await get(stale.id)).status, 'filled');
      assert.equal(await copy.retrySales(LEADER), 0, 'filled: never tried again');

      // One taken over while it's sent (just before its hash is kept): the older try signs nothing and writes nothing.
      await db.query(`INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, side, asset_id, status, filled_usd, filled_shares) VALUES ($1, $2, $3, $4, 'BUY', $5, 'filled', 10, 20)`,
        [crypto.randomUUID(), acct.id, follow.id, sess.id, ASSET]);
      let later = null;
      auto.sendAsSession = async (built, onHash, ...rest) => sendAsSession0(built, async hash => {
        const { rows: [r] } = await db.query(`UPDATE polymarket_copy_orders SET attempt = $1 WHERE order_hash IS NULL AND status = 'sending' AND side = 'SELL' AND created_at >= $2 RETURNING *`, [crypto.randomUUID(), since]);
        later = r;
        return onHash(hash);
      }, ...rest);
      const t3 = trade('SELL', 50, 0.5);
      leaderTrades = [t3, ...leaderTrades];
      await copy.watch(LEADER);
      auto.sendAsSession = sendAsSession0;
      assert.ok(later, 'taken over mid-send');
      assert.equal(sent.length, n + 1, 'the older try sent nothing');
      const left = await get(later.id);
      assert.equal(left.status, 'sending'); assert.equal(left.attempt, later.attempt); assert.equal(left.order_hash, null); assert.equal(left.signed_at, null);
      await db.query(`DELETE FROM polymarket_copy_orders WHERE id = $1`, [later.id]);

      // The page: a failed sale RektBull will try again says until when; one it won't (too old, or the trader traded since) doesn't.
      const fsig = await signal('SELL');
      const { rows: [failed] } = await db.query(
        `INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, signal_id, side, asset_id, status, error, retry_at)
         VALUES ($1, $2, $3, $4, $5, 'SELL', $6, 'failed', 'nothing was sold yet. RektBull tries again', now() + interval '30 seconds') RETURNING *`,
        [crypto.randomUUID(), acct.id, follow.id, sess.id, fsig.id, ASSET]);
      const shown = async () => (await copy.overview(acct)).copies.find(c => c.id === failed.id);
      const c1 = await shown();
      assert.ok(c1.retry, 'a try is coming');
      assert.equal(new Date(c1.retry.next_at).getTime(), new Date(failed.retry_at).getTime());
      assert.equal(new Date(c1.retry.until).getTime(), (Number(fsig.traded_at) + require('../src/config/env').polymarketCopyMaxAgeS) * 1000);
      const sinceSig = await signal('BUY');
      await db.query(`UPDATE polymarket_copy_signals SET traded_at = $2 WHERE id = $1`, [sinceSig.id, Number(fsig.traded_at) + 1]);
      assert.equal((await shown()).retry, undefined, 'the trader traded that outcome since: no more tries');
      await db.query('DELETE FROM polymarket_copy_signals WHERE id = $1', [sinceSig.id]);
      assert.ok((await shown()).retry);
      await db.query(`UPDATE polymarket_copy_signals SET traded_at = traded_at - 3600 WHERE id = $1`, [fsig.id]);
      assert.equal((await shown()).retry, undefined, 'too old: no more tries');
    } finally {
      answer = answer0; auto.sendAsSession = sendAsSession0;
      await db.query(`DELETE FROM polymarket_copy_orders WHERE follow_id = $1 AND created_at >= $2`, [follow.id, since]);
      await db.query(`DELETE FROM polymarket_copy_orders WHERE signal_id = ANY($1)`, [sigs]);
      await db.query('DELETE FROM polymarket_copy_signals WHERE id = ANY($1)', [sigs]);
    }
  });

  await t.test('#228 review: a recovered sale\'s stopped try is retired at once; a try\'s sizing lands only on its own try; reconciliation leaves an unsigned sale due; the page announces only a try that can run', async () => {
    const { rows: [{ since }] } = await db.query('SELECT clock_timestamp() AS since');
    const env = require('../src/config/env');
    const answer0 = answer; const positionsFor0 = markets.positionsFor; const context0 = desk.context; const maxAge0 = env.polymarketCopyMaxAgeS;
    answer = b => ({ status: 'matched', making: Number(b.order.makerAmount), taking: Math.round(Number(b.order.makerAmount) * 0.5) });
    const sigs = []; let shifted = [];
    const get = async id => (await db.query('SELECT * FROM polymarket_copy_orders WHERE id = $1', [id])).rows[0];
    const signal = async (ago = 0) => {
      const { rows: [g] } = await db.query(
        `INSERT INTO polymarket_copy_signals (leader, side, token_id, slug, outcome, price, shares, usd, traded_at, tx_hash, via) VALUES ($1, 'SELL', $2, 'alpha', 'Yes', 0.5, 50, 25, $3, $4, 'poll') RETURNING *`,
        [LEADER, ASSET, now() - ago, '0x' + crypto.randomBytes(32).toString('hex')]);
      sigs.push(g.id); return g;
    };
    const bought = () => db.query(`INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, side, asset_id, status, filled_usd, filled_shares) VALUES ($1, $2, $3, $4, 'BUY', $5, 'filled', 10, 20)`,
      [crypto.randomUUID(), acct.id, follow.id, sess.id, ASSET]);
    // A sale recorded `mins` minutes ago, then the service stopped before its hash was kept (nothing signed).
    const stopped = async (sig, mins) => (await db.query(
      `INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, signal_id, side, market, asset_id, outcome, shares, status, attempt, created_at)
       VALUES ($1, $2, $3, $4, $5, 'SELL', 'alpha', $6, 'Yes', 20, 'sending', $7, now() - make_interval(mins => $8)) RETURNING *`,
      [crypto.randomUUID(), acct.id, follow.id, sess.id, sig.id, ASSET, crypto.randomUUID(), mins])).rows[0];
    try {
      positions.set(WALLET.toLowerCase(), 20);
      positions.set(LEADER, 0);

      // Reconciliation runs before the copy pass. With a copy window longer than its ten minutes, a sale left mid-send
      // with nothing signed is still the user's exit: it's left due for a try again, its stopped try retired, never
      // ended with no retry. A buy left so isn't tried again.
      env.polymarketCopyMaxAgeS = 3600;
      const rsig = await signal(11 * 60);
      // (the earlier steps' trades of this outcome, moved before it for this step, so none counts as since)
      shifted = (await db.query(`UPDATE polymarket_copy_signals SET traded_at = traded_at - 86400 WHERE leader = $1 AND token_id = $2 AND id <> $3 AND traded_at >= $4 RETURNING id`,
        [LEADER, ASSET, rsig.id, rsig.traded_at])).rows.map(r => r.id);
      await bought();
      const rstale = await stopped(rsig, 11);
      const { rows: [rbuy] } = await db.query(
        `INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, side, asset_id, amount_usd, status, attempt, created_at)
         VALUES ($1, $2, $3, $4, 'BUY', $5, 10, 'sending', $6, now() - interval '11 minutes') RETURNING *`,
        [crypto.randomUUID(), acct.id, follow.id, sess.id, ASSET, crypto.randomUUID()]);
      await auto.reconcile();
      const r1 = await get(rstale.id);
      assert.equal(r1.status, 'failed');
      assert.ok(r1.retry_at && new Date(r1.retry_at) <= new Date(), 'left due for a try again');
      assert.notEqual(r1.attempt, rstale.attempt, 'its stopped try retired');
      assert.match(r1.error, /nothing was sold yet\. RektBull tries again while the trader's sale is recent/);
      assert.ok((await copy.overview(acct)).copies.find(c => c.id === rstale.id).retry, 'the page says a try is coming');
      const b1 = await get(rbuy.id);
      assert.equal(b1.status, 'failed'); assert.equal(b1.retry_at, null); assert.equal(b1.error, 'Never sent: RektBull stopped before sending it.');
      let n = sent.length;
      await copy.tick();
      assert.equal(sent.length, n + 1, 'sold on the try again');
      assert.equal(sent.at(-1).order.side, 'SELL');
      assert.equal((await get(rstale.id)).status, 'filled');
      await db.query('UPDATE polymarket_copy_signals SET traded_at = traded_at + 86400 WHERE id = ANY($1)', [shifted]); shifted = [];
      env.polymarketCopyMaxAgeS = maxAge0;

      // The copy pass's own recovery retires the stopped try in the same write that queues the retry. Should its sender
      // go on just then (here: as the try again makes its first read), its 'skipped' for a lost lease lands nowhere, nor
      // does a late hash, and the try again sells.
      await bought();
      const sig = await signal();
      const stale = await stopped(sig, 2);
      let resumed = null;
      markets.positionsFor = async (w, o) => {
        if (!resumed) {
          resumed = {
            finish: await copy._finish(stale, 'skipped', { error: 'stalled' }),
            hash: (await db.query('UPDATE polymarket_copy_orders SET order_hash = $2 WHERE id = $1 AND attempt = $3', [stale.id, '0x' + 'ab'.repeat(32), stale.attempt])).rowCount,
          };
        }
        return positionsFor0(w, o);
      };
      n = sent.length;
      await copy.tick();
      markets.positionsFor = positionsFor0;
      assert.ok(resumed, 'the try again ran');
      assert.deepEqual(resumed.finish, { superseded: true }, 'the stopped try\'s result lands nowhere');
      assert.equal(resumed.hash, 0, 'nor its hash');
      assert.equal(sent.length, n + 1, 'sold on the try again');
      const sold = await get(stale.id);
      assert.equal(sold.status, 'filled'); assert.notEqual(sold.attempt, stale.attempt);

      // A try a later one took over between its record and its sizing (re-sized from Polygon's figure): its size isn't
      // written over the later try's, and it sends nothing.
      await bought();
      positions.set(LEADER, 50); // the Data API: the trader has as much left as they sold, so half is sold...
      chainShares.set(LEADER.toLowerCase(), 0); // ...but Polygon says none is left, so all of it: re-sized
      let took = null;
      desk.context = async (...a) => {
        if (!took) {
          took = (await db.query(`UPDATE polymarket_copy_orders SET attempt = $1, shares = 7 WHERE side = 'SELL' AND status = 'sending' AND order_hash IS NULL AND created_at >= $2 RETURNING *`,
            [crypto.randomUUID(), since])).rows[0];
        }
        return context0(...a);
      };
      const t1 = trade('SELL', 50, 0.5);
      leaderTrades = [t1, ...leaderTrades];
      n = sent.length;
      await copy.watch(LEADER);
      desk.context = context0; chainShares.delete(LEADER.toLowerCase()); positions.set(LEADER, 0);
      assert.ok(took, 'taken over before it was sized');
      assert.equal(sent.length, n, 'the older try sent nothing');
      const left = await get(took.id);
      assert.equal(Number(left.shares), 7, 'the later try\'s size stands');
      assert.equal(left.attempt, took.attempt); assert.equal(left.status, 'sending');
      await db.query('DELETE FROM polymarket_copy_orders WHERE id = $1', [took.id]);

      // The page: a try due only after the trader's sale is too old to copy can't run, so it isn't announced.
      const fsig = await signal();
      const until = Number(fsig.traded_at) + env.polymarketCopyMaxAgeS;
      const { rows: [failed] } = await db.query(
        `INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, signal_id, side, asset_id, status, error, retry_at)
         VALUES ($1, $2, $3, $4, $5, 'SELL', $6, 'failed', 'nothing was sold yet. RektBull tries again', to_timestamp($7 - 5)) RETURNING *`,
        [crypto.randomUUID(), acct.id, follow.id, sess.id, fsig.id, ASSET, until]);
      const shown = async () => (await copy.overview(acct)).copies.find(c => c.id === failed.id);
      assert.ok((await shown()).retry, 'due inside the window: a try is coming');
      await db.query('UPDATE polymarket_copy_orders SET retry_at = to_timestamp($2) WHERE id = $1', [failed.id, until]);
      assert.equal((await shown()).retry, undefined, 'due as the window ends: no try');
      await db.query('UPDATE polymarket_copy_orders SET retry_at = to_timestamp($2 + 25) WHERE id = $1', [failed.id, until]);
      assert.equal((await shown()).retry, undefined, 'due after it: no try');
      await db.query('DELETE FROM polymarket_copy_orders WHERE id = $1', [failed.id]);

      // #240 review: a stalled read's 'skipped' for a trade is only recorded if the trade has no copy order yet. A sale the
      // recovery queued to try again (its sender, stopped, handed it over) stays due.
      await bought();
      const hsig = await signal();
      const { rows: [handed] } = await db.query(
        `INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, signal_id, side, market, asset_id, outcome, shares, status, error, retry_at, attempt)
         VALUES ($1, $2, $3, $4, $5, 'SELL', 'alpha', $6, 'Yes', 20, 'failed', 'nothing was sold yet. RektBull tries again', now(), $7) RETURNING *`,
        [crypto.randomUUID(), acct.id, follow.id, sess.id, hsig.id, ASSET, crypto.randomUUID()]);
      const { rows: [live] } = await db.query('SELECT * FROM polymarket_copy_follows WHERE id = $1', [follow.id]);
      assert.equal(await copy._stalled(live, hsig), null, 'nothing recorded over it');
      const kept = await get(handed.id);
      assert.equal(kept.status, 'failed'); assert.ok(kept.retry_at, 'still due'); assert.equal(kept.attempt, handed.attempt);
      n = sent.length;
      await copy.tick();
      assert.equal(sent.length, n + 1, 'and sold on the try again');
      assert.equal((await get(handed.id)).status, 'filled');

      // #240 review: a retry belongs to the automatic trading it was recorded under. Once the account's key is revoked
      // after it (automatic trading stopped, or the wallet unlinked), it's never tried, even under a key authorized since.
      await bought();
      const ksig = await signal();
      const { rows: [queued] } = await db.query(
        `INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, signal_id, side, market, asset_id, outcome, shares, status, error, retry_at, attempt, created_at)
         VALUES ($1, $2, $3, $4, $5, 'SELL', 'alpha', $6, 'Yes', 20, 'failed', 'nothing was sold yet. RektBull tries again', now(), $7, now() - interval '1 minute') RETURNING *`,
        [crypto.randomUUID(), acct.id, follow.id, sess.id, ksig.id, ASSET, crypto.randomUUID()]);
      const oldKey = crypto.randomUUID();
      await db.query(
        `INSERT INTO polymarket_sessions (id, account_id, signer, wallet, session_signer, valid_until, stop_at, max_order_usd, max_day_usd, status, created_at, ended_at)
         SELECT $1, account_id, signer, wallet, session_signer, valid_until, stop_at, max_order_usd, max_day_usd, 'revoked', now() - interval '1 hour', now() - interval '30 seconds' FROM polymarket_sessions WHERE id = $2`,
        [oldKey, sess.id]);
      try {
        n = sent.length;
        await copy.tick();
        assert.equal(sent.length, n, 'not tried under the key authorized since');
        const ended = await get(queued.id);
        assert.equal(ended.status, 'failed'); assert.equal(ended.retry_at, null, 'and never again');
        assert.match(ended.error, /automatic trading was stopped before RektBull could try again: nothing was sold/);
        assert.equal((await copy.overview(acct)).copies.find(c => c.id === queued.id).retry, undefined, 'the page says no try is coming');
        // One recorded after that revoke is tried as usual.
        await db.query(`UPDATE polymarket_copy_orders SET retry_at = now(), created_at = now() WHERE id = $1`, [queued.id]);
        await copy.tick();
        assert.equal(sent.length, n + 1, 'a retry recorded after the revoke is tried');
      } finally {
        await db.query('DELETE FROM polymarket_sessions WHERE id = $1', [oldKey]);
      }
    } finally {
      answer = answer0; markets.positionsFor = positionsFor0; desk.context = context0; env.polymarketCopyMaxAgeS = maxAge0;
      chainShares.delete(LEADER.toLowerCase()); positions.set(LEADER, 0);
      if (shifted.length) await db.query('UPDATE polymarket_copy_signals SET traded_at = traded_at + 86400 WHERE id = ANY($1)', [shifted]);
      await db.query(`DELETE FROM polymarket_copy_orders WHERE follow_id = $1 AND created_at >= $2`, [follow.id, since]);
      await db.query(`DELETE FROM polymarket_copy_orders WHERE signal_id = ANY($1)`, [sigs]);
      await db.query('DELETE FROM polymarket_copy_signals WHERE id = ANY($1)', [sigs]);
    }
  });

  await t.test('a stop that lands while a copy is sent waits for that one order, then holds (OPEN_ITEMS 9)', async () => {
    const { rows: [{ since }] } = await db.query('SELECT clock_timestamp() AS since');
    await db.query(`INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, side, asset_id, status, filled_usd, filled_shares) VALUES ($1, $2, $3, $4, 'BUY', $5, 'filled', 10, 20)`,
      [crypto.randomUUID(), acct.id, follow.id, sess.id, ASSET]);
    positions.set(WALLET.toLowerCase(), 20);
    positions.set(LEADER, 0);
    const post = pm.http.post;
    let stopping = null; let doneWhilePosting = null;
    pm.http.post = async (url, body, opts) => {
      stopping = copy.stop(acct, follow.id); // the user stops copying while the sale is on its way
      let done = false; stopping.then(() => { done = true; });
      await new Promise(r => setTimeout(r, 300));
      doneWhilePosting = done;
      return post(url, body, opts);
    };
    const n = sent.length;
    try {
      leaderTrades = [trade('SELL', 50, 0.5), ...leaderTrades];
      await copy.watch(LEADER);
    } finally { pm.http.post = post; }
    assert.equal(sent.length, n + 1, 'the sale on its way went out');
    assert.equal(doneWhilePosting, false, 'the stop waited for it');
    assert.equal((await stopping).follow.status, 'stopped');
    // A copy that comes after the stop reads the follow as it is now: nothing is signed.
    const { rows: [row] } = await db.query(`INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, side, asset_id, status)
      VALUES ($1, $2, $3, $4, 'SELL', $5, 'sending') RETURNING *`, [crypto.randomUUID(), acct.id, follow.id, sess.id, ASSET]);
    const out = await copy._send(row, { summary: { side: 'SELL' } }, { exit: true });
    assert.equal(out.status, 'refused'); assert.match(out.error, /Not sent: you stopped copying this trader automatically\. Nothing was sent\./);
    assert.equal(sent.length, n + 1);
    await db.query(`UPDATE polymarket_copy_follows SET status = 'active', stop_reason = NULL, stopped_at = NULL WHERE id = $1`, [follow.id]);
    await db.query(`DELETE FROM polymarket_copy_orders WHERE follow_id = $1 AND created_at >= $2`, [follow.id, since]);
  });

  await t.test('a copy whose hold is lost before it\'s signed, or whose settings changed since it was priced, sends nothing (#216 review)', async () => {
    const { rows: [{ since }] } = await db.query('SELECT clock_timestamp() AS since');
    await db.query(`INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, side, asset_id, status, filled_usd, filled_shares) VALUES ($1, $2, $3, $4, 'BUY', $5, 'filled', 10, 20)`,
      [crypto.randomUUID(), acct.id, follow.id, sess.id, ASSET]);
    positions.set(WALLET.toLowerCase(), 20);
    positions.set(LEADER, 0);
    const last = async () => (await db.query(`SELECT * FROM polymarket_copy_orders WHERE side = 'SELL' AND created_at >= $1 ORDER BY created_at DESC LIMIT 1`, [since])).rows[0];
    const n = sent.length;
    // The hold's own connection is ended at its first check (before the sale's hash is kept), while the sale's hash is written (after the check before that
    // wait: a hold lost there must sign nothing), or once it's signed (before it's posted): its rows aren't held any more
    // (a stop may have gone through), so nothing is sent, and nothing is signed once it's lost.
    const tx0 = db.holdTx; const sign0 = sessionKey.signTypedData; const q0 = db.query;
    for (const when of ['start', 'hash', 'signed']) {
      let pid = null; let lost = false; let signedAfter = 0;
      const lose = async () => { await q0.call(db, 'SELECT pg_terminate_backend($1)', [pid]); await new Promise(r => setTimeout(r, 100)); lost = true; };
      db.holdTx = fn => tx0(async (c, alive) => {
        ({ rows: [{ pid }] } = await c.query('SELECT pg_backend_pid() AS pid'));
        return fn(c, async () => { if (when === 'start' && !lost) await lose(); return alive(); });
      });
      db.query = async function (sql, params) {
        if (when === 'hash' && pid && !lost && /SET order_hash/.test(sql)) await lose();
        return q0.call(this, sql, params);
      };
      sessionKey.signTypedData = async function (...a) {
        if (lost) signedAfter++;
        const out = await sign0.apply(this, a);
        if (when === 'signed' && pid && !lost) await lose();
        return out;
      };
      try {
        leaderTrades = [trade('SELL', 50, 0.5), ...leaderTrades];
        await copy.watch(LEADER);
      } finally { db.holdTx = tx0; db.query = q0; sessionKey.signTypedData = sign0; }
      assert.ok(lost, `the hold was lost (${when})`);
      assert.equal(sent.length, n, 'nothing sent');
      assert.equal(signedAfter, 0, 'nothing signed once the hold was lost');
      const lostRow = await last();
      assert.equal(lostRow.status, 'failed'); assert.match(lostRow.error, /the hold on its rows was lost .* just before selling: nothing was sold/);
      if (when === 'start') {
        assert.equal(lostRow.order_hash, null, 'no hash kept, not signed');
        assert.ok(lostRow.retry_at, 'tried again'); assert.match(lostRow.error, /nothing was sold yet\. RektBull tries again/);
      } else {
        if (when === 'hash') assert.ok(lostRow.order_hash && !lostRow.signed_at, 'its hash kept, never signed');
        else assert.ok(lostRow.order_hash && lostRow.signed_at, 'signed, never posted');
        // Its hash kept: never tried again (finish), though nothing was sold.
        assert.equal(lostRow.retry_at, null, 'never tried again once its hash is kept'); assert.match(lostRow.error, /Sell it on this page/);
      }
    }
    // Settings saved while the sale was priced (here: a tighter price limit): it isn't the user's copy any more.
    const ctx = desk.context;
    desk.context = async (...a) => {
      desk.context = ctx;
      await db.query('UPDATE polymarket_copy_follows SET max_over_cents = max_over_cents + 1 WHERE id = $1', [follow.id]);
      return ctx(...a);
    };
    try {
      leaderTrades = [trade('SELL', 50, 0.5), ...leaderTrades];
      await copy.watch(LEADER);
    } finally { desk.context = ctx; }
    assert.equal(sent.length, n, 'nothing signed or sent');
    const changed = await last();
    // A sale is tried again, priced by the settings as they are then (#220).
    assert.equal(changed.status, 'failed'); assert.match(changed.error, /The trader sold, but you changed your copy settings since it was priced: nothing was sold yet\. RektBull tries again/);
    assert.ok(changed.retry_at, 'tried again');
    await db.query('UPDATE polymarket_copy_follows SET max_over_cents = max_over_cents - 1 WHERE id = $1', [follow.id]);
    // A sale that waited too long for its hold after it was sized (a hand sale meanwhile might not be counted): not sent,
    // tried again, and then sized and sold from a fresh read (#216 review).
    const sizedMax = copy._sale.sizedMaxMs;
    copy._sale.sizedMaxMs = 50;
    db.holdTx = fn => new Promise(r => setTimeout(r, 120)).then(() => tx0(fn)); // the hold pool's queue
    try {
      leaderTrades = [trade('SELL', 50, 0.5), ...leaderTrades];
      await copy.watch(LEADER);
    } finally { db.holdTx = tx0; copy._sale.sizedMaxMs = sizedMax; }
    assert.equal(sent.length, n, 'nothing signed or sent');
    const waited = await last();
    assert.equal(waited.status, 'failed'); assert.match(waited.error, /it waited \d+ seconds to be sent after it was sized, so a sale you made yourself meanwhile might not be counted: nothing was sold yet/);
    assert.ok(waited.retry_at);
    await db.query(`UPDATE polymarket_copy_orders SET retry_at = now() - interval '1 second' WHERE id = $1`, [waited.id]);
    assert.equal(await copy.retrySales(LEADER), 1);
    assert.equal(sent.length, n + 1, 'sized again and sold');
    assert.equal((await db.query('SELECT status FROM polymarket_copy_orders WHERE id = $1', [waited.id])).rows[0].status, 'filled');
    // The sizing's age is checked again after the waits that follow the hold (#220 review): late once the hold's probe
    // answered, before its hash is kept, it's tried again; late once it's signed, it's never posted, and not tried again.
    const realDate = Date.now;
    for (const when of ['probe', 'signed']) {
      let late = 0;
      Date.now = () => realDate() + late;
      const sign0 = sessionKey.signTypedData;
      if (when === 'probe') {
        db.holdTx = fn => tx0(async (c, alive) => fn(c, async () => { await alive(); late = copy._sale.sizedMaxMs + 1000; }));
      } else {
        sessionKey.signTypedData = async function (...a) { const out = await sign0.apply(this, a); late = copy._sale.sizedMaxMs + 1000; return out; };
      }
      try {
        leaderTrades = [trade('SELL', 50, 0.5), ...leaderTrades];
        await copy.watch(LEADER);
      } finally { Date.now = realDate; db.holdTx = tx0; sessionKey.signTypedData = sign0; }
      assert.ok(late > 0, `it got as far as the ${when}`);
      assert.equal(sent.length, n + 1, `${when}: nothing posted`);
      const tooLate = await last();
      assert.equal(tooLate.status, 'failed', `${when}: ${tooLate.error}`);
      assert.match(tooLate.error, /it waited \d+ seconds to be sent after it was sized/);
      if (when === 'probe') {
        assert.equal(tooLate.order_hash, null, 'no hash kept, not signed');
        assert.ok(tooLate.retry_at, 'tried again'); assert.match(tooLate.error, /nothing was sold yet\. RektBull tries again/);
      } else {
        assert.ok(tooLate.order_hash && tooLate.signed_at, 'signed, never posted');
        assert.equal(tooLate.retry_at, null, 'not tried again'); assert.match(tooLate.error, /nothing was sold\. Sell it on this page/);
      }
      await db.query('UPDATE polymarket_copy_orders SET retry_at = NULL WHERE id = $1', [tooLate.id]);
    }
    // A buy-only setting saved meanwhile (here: the buy amount) doesn't change a sale: it's still sent (#216 review).
    desk.context = async (...a) => {
      desk.context = ctx;
      await db.query('UPDATE polymarket_copy_follows SET order_usd = order_usd + 1 WHERE id = $1', [follow.id]);
      return ctx(...a);
    };
    try {
      leaderTrades = [trade('SELL', 50, 0.5), ...leaderTrades];
      await copy.watch(LEADER);
    } finally { desk.context = ctx; }
    assert.equal(sent.length, n + 2, 'the sale was sent');
    const unrelated = await last();
    assert.notEqual(unrelated.status, 'refused', String(unrelated.error));
    assert.equal(sent[sent.length - 1].order.side, 'SELL');
    await db.query('UPDATE polymarket_copy_follows SET order_usd = order_usd - 1 WHERE id = $1', [follow.id]);
    await db.query(`DELETE FROM polymarket_copy_orders WHERE follow_id = $1 AND created_at >= $2`, [follow.id, since]);
  });

  await t.test('the overview; stopping is never blocked, and an ended key turns automatic copies off', async () => {
    const o = await copy.overview(acct);
    assert.equal(o.follows.length, 1); assert.ok(o.signals.length >= 5); assert.ok(o.copies.length >= 5);
    assert.equal(o.session.status, 'active');
    await db.query(`UPDATE polymarket_sessions SET status = 'revoked'`);
    leaderTrades = [trade('BUY', 100, 0.5), ...leaderTrades];
    await copy.watch(LEADER);
    const { rows: [f] } = await db.query('SELECT automatic FROM polymarket_copy_follows WHERE id = $1', [follow.id]);
    assert.equal(f.automatic, false);
    const s = await copy.stop(acct, follow.id);
    assert.equal(s.follow.status, 'stopped');
  });

  await t.test('the AI\'s entries: the worker plans, the trade service places once; a key used only for copying takes none', async () => {
    await settings.set('forecasts', { polymarket: true, polymarket_auto: true }, { wallet: '0xadmin', action: 'forecasts', reason: 'test' });
    await db.query(`UPDATE polymarket_sessions SET status = 'ended'`);
    await db.query(`INSERT INTO passes (account_id, product, starts_at, ends_at) VALUES ($1, 'pro_30d', now(), now() + interval '30 days')`, [acct.id]);
    const copyOnly = await newSession({ ai_entries: false });
    const { rows: [fc] } = await db.query(`INSERT INTO ai_forecasts (venue, stage, market, question, outcome, asset_id, ai_prob, market_prob, confidence, reasoning, sources, model, cost_usd)
      VALUES ('polymarket', 'research', 'alpha', 'Will alpha happen?', 'Yes', $1, 0.7, 0.52, 'high', 'r', '[]', 'm', 0.1) RETURNING *`, [ASSET]);
    answer = () => ({ status: 'matched', making: 40e6, taking: 76e6 });
    const n = sent.length;
    assert.equal(await auto.queueForecast(fc, { side: 'Yes', assetId: ASSET, priceLimit: 0.6 }), 1);
    assert.equal(sent.length, n, 'the worker sends nothing');
    assert.equal(await auto.placePending(), 0, 'the only key takes no AI entries');
    assert.equal(sent.length, n);
    assert.equal(await auto.placePending(), 0, 'placed once: the plan is done');
    await db.query(`UPDATE polymarket_sessions SET ai_entries = true WHERE id = $1`, [copyOnly.id]);
    const { rows: [fc2] } = await db.query(`INSERT INTO ai_forecasts (venue, stage, market, question, outcome, asset_id, ai_prob, market_prob, confidence, reasoning, sources, model, cost_usd)
      VALUES ('polymarket', 'research', 'alpha', 'Will alpha happen?', 'Yes', $1, 0.7, 0.52, 'high', 'r', '[]', 'm', 0.1) RETURNING *`, [ASSET]);
    await auto.queueForecast(fc2, { side: 'Yes', assetId: ASSET, priceLimit: 0.6 });
    assert.equal(await auto.placePending(), 1);
    assert.equal(sent.length, n + 1);
    const off = await auto.setAiEntries(acct, false);
    assert.equal(off.ai_entries, false);
  });

  await t.test('a read whose lease another read took records and copies nothing more, and says so for what it had recorded (#206 review)', async () => {
    const { LeaseLost } = require('../src/lib/readLease');
    await db.query(`UPDATE polymarket_copy_follows SET status = 'active', automatic = true, follow_sells = true, thin_books = false WHERE id = $1`, [follow.id]);
    await db.query(`UPDATE polymarket_sessions SET status = 'ended'`);
    sess = await newSession({ max_day_usd: 1000 });
    await db.query(`DELETE FROM polymarket_copy_orders WHERE created_at > now() - interval '1 hour'`); // room in the day's limit
    liquidity = 20000;
    answer = () => ({ status: 'matched', making: 30e6, taking: 60e6 });
    // A lease that's another read's from the moment trade `x` is recorded (or at once).
    const lapsing = x => ({ fence: async (q = db) => {
      if (!x || (await q.query('SELECT 1 FROM polymarket_copy_signals WHERE tx_hash = $1', [x.transaction_hash])).rows.length) throw new LeaseLost('the read lease lapsed');
    } });
    const sinceNow = async () => Number((await db.query('SELECT since FROM polymarket_copy_leaders WHERE leader = $1', [LEADER])).rows[0].since);
    const signalOf = async tx => (await db.query('SELECT id FROM polymarket_copy_signals WHERE tx_hash = $1', [tx])).rows[0];
    const ordersOf = async id => (await db.query('SELECT * FROM polymarket_copy_orders WHERE signal_id = $1', [id])).rows;

    // Lost before it recorded anything: nothing recorded, sent or moved on; the read that has the lease copies it.
    const a = trade('BUY', 100, 0.5);
    leaderTrades = [a, ...leaderTrades];
    const since = await sinceNow();
    const n = sent.length;
    await assert.rejects(copy.watch(LEADER, { lease: lapsing(null) }), LeaseLost);
    assert.equal(await signalOf(a.transaction_hash), undefined, 'not recorded');
    assert.equal(sent.length, n);
    assert.equal(await sinceNow(), since, 'where reading starts is unmoved');
    assert.equal(await copy.watch(LEADER), 1);
    assert.equal(sent.length, n + 1, 'copied by the next read');

    // Lost after it recorded two trades, before it copied them: neither sent, now or later (a later read's trades may be
    // copied already), and each told as skipped.
    const b = trade('BUY', 100, 0.5, 1); const c = trade('BUY', 100, 0.5);
    leaderTrades = [c, b, ...leaderTrades];
    await assert.rejects(copy.watch(LEADER, { lease: lapsing(c) }), LeaseLost);
    assert.equal(sent.length, n + 1, 'nothing sent');
    for (const x of [b, c]) {
      const sig = await signalOf(x.transaction_hash);
      assert.ok(sig, 'recorded while the lease was its own');
      const rows = await ordersOf(sig.id);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].status, 'skipped');
      assert.match(rows[0].error, /^Not copied: RektBull's read of this trader stalled before copying it and a later read had taken over, so it wasn't copied out of order\. Nothing was sent\.$/);
    }
    assert.equal(await copy.watch(LEADER), 0, 'not new to the next read');
    assert.equal(sent.length, n + 1, 'and never copied late');

    // Lost after its order was recorded, just before it's signed: nothing sent, and the order skipped, saying why.
    const e = trade('BUY', 100, 0.5);
    leaderTrades = [e, ...leaderTrades];
    const onOrder = { fence: async (q = db) => {
      const { rows } = await q.query('SELECT 1 FROM polymarket_copy_orders o JOIN polymarket_copy_signals s ON s.id = o.signal_id WHERE s.tx_hash = $1', [e.transaction_hash]);
      if (rows.length) throw new LeaseLost('the read lease lapsed');
    } };
    await assert.rejects(copy.watch(LEADER, { lease: onOrder }), LeaseLost);
    assert.equal(sent.length, n + 1, 'nothing signed or sent');
    const held = await ordersOf((await signalOf(e.transaction_hash)).id);
    assert.equal(held.length, 1); assert.equal(held[0].status, 'skipped'); assert.match(held[0].error, /stalled before copying it/);
    assert.equal(held[0].order_hash, null);

    // Signed, then a pause (a process frozen past most of the lease) before it's posted: the lease is checked as it's
    // posted (lease.held), so it isn't sent, though its lease was renewed just before signing (#206 review).
    const { LEASE_S, POST_MARGIN_S } = require('../src/lib/readLease');
    const g = trade('BUY', 100, 0.5);
    leaderTrades = [g, ...leaderTrades];
    const realNow = performance.now.bind(performance);
    const realSign = sessionKey.signTypedData;
    let paused = 0;
    performance.now = () => realNow() + paused;
    sessionKey.signTypedData = async function (...args) { paused = (LEASE_S - POST_MARGIN_S) * 1000; return realSign.apply(this, args); };
    try {
      assert.equal(await copy.watchOne(LEADER), 0, 'the read ends, its lease too old to send on');
    } finally { performance.now = realNow; sessionKey.signTypedData = realSign; }
    assert.equal(sent.length, n + 1, 'signed, never posted');
    const frozen = await ordersOf((await signalOf(g.transaction_hash)).id);
    assert.equal(frozen.length, 1); assert.equal(frozen[0].status, 'skipped'); assert.match(frozen[0].error, /stalled before copying it/);
    assert.ok(frozen[0].order_hash, 'its hash kept as it was signed');
    assert.equal(await copy.watch(LEADER), 0, 'not copied late by the next read');
    assert.equal(sent.length, n + 1);
    // The same with the machine suspended while it signed: its monotonic clock stops, the wall clock doesn't.
    const h = trade('BUY', 100, 0.5);
    leaderTrades = [h, ...leaderTrades];
    const realDate = Date.now;
    let slept = 0;
    Date.now = () => realDate() + slept;
    sessionKey.signTypedData = async function (...args) { slept = (LEASE_S - POST_MARGIN_S) * 1000; return realSign.apply(this, args); };
    try {
      assert.equal(await copy.watchOne(LEADER), 0, 'the read ends: by the wall clock its lease is too old to send on');
    } finally { Date.now = realDate; sessionKey.signTypedData = realSign; }
    assert.equal(sent.length, n + 1, 'signed, never posted');
    const slept_ = await ordersOf((await signalOf(h.transaction_hash)).id);
    assert.equal(slept_.length, 1); assert.equal(slept_[0].status, 'skipped');
    // The same with the hold's own probe slow to answer once it's signed: the lease is checked after that probe, last
    // before the post, so the wait counts and it isn't sent (#216 review).
    const k = trade('BUY', 100, 0.5);
    leaderTrades = [k, ...leaderTrades];
    const realHoldTx = db.holdTx;
    let signed = false;
    paused = 0;
    performance.now = () => realNow() + paused;
    sessionKey.signTypedData = async function (...args) { signed = true; return realSign.apply(this, args); };
    db.holdTx = fn => realHoldTx(async (c, alive) => fn(c, async () => { await alive(); if (signed) paused = (LEASE_S - POST_MARGIN_S) * 1000; }));
    try {
      assert.equal(await copy.watchOne(LEADER), 0, 'the read ends: its lease too old to send on once the probe answered');
    } finally { performance.now = realNow; sessionKey.signTypedData = realSign; db.holdTx = realHoldTx; }
    assert.ok(signed, 'it got as far as signing');
    assert.equal(sent.length, n + 1, 'signed, never posted');
    const probed = await ordersOf((await signalOf(k.transaction_hash)).id);
    assert.equal(probed.length, 1); assert.equal(probed[0].status, 'skipped'); assert.match(probed[0].error, /stalled before copying it/);

    // Lost as it was about to record a sale's order: nothing sold.
    positions.set(WALLET.toLowerCase(), 60);
    const d = trade('SELL', 100, 0.5);
    leaderTrades = [d, ...leaderTrades];
    await assert.rejects(copy.watch(LEADER, { lease: lapsing(d) }), LeaseLost);
    assert.equal(sent.length, n + 1, 'nothing sold');
    const sale = await ordersOf((await signalOf(d.transaction_hash)).id);
    assert.equal(sale.length, 1); assert.equal(sale[0].status, 'skipped'); assert.match(sale[0].error, /^The trader sold, but RektBull's read of them stalled/);
    positions.delete(WALLET.toLowerCase());
    await db.query(`UPDATE polymarket_copy_follows SET automatic = false WHERE id = $1`, [follow.id]);
  });

  await t.test('the live feed: a read until the Data API has the trade, one read of a trader at a time, the backstop pace, the delays', async () => {
    const stream = require('../src/polymarket/copyStream');
    const realCovering = stream.covering;
    t.after(() => { stream.covering = realCovering; });
    await db.query(`UPDATE polymarket_copy_follows SET status = 'active', automatic = false WHERE id = $1`, [follow.id]);

    // The feed saw the fill before the Data API has it: read again each second until it's there.
    const late = trade('BUY', 20, 0.5);
    let reads = 0;
    const realTrades = pm.trades;
    pm.trades = async () => { reads++; return { trades: reads >= 3 ? [late, ...leaderTrades] : leaderTrades, complete: true }; }; // only the trader's are read here
    try {
      const t0 = Date.now();
      assert.equal(await copy.readNow(LEADER, [late.transaction_hash.toUpperCase()]), 1);
      assert.equal(reads, 3, 'read until the trade was indexed, and no more');
      assert.ok(Date.now() - t0 >= 1900, 'a second between reads');
      const { rows: [sig] } = await db.query('SELECT via FROM polymarket_copy_signals WHERE tx_hash = $1', [late.transaction_hash]);
      assert.equal(sig.via, 'stream');

      // One the Data API never shows: given up on after the time allowed (the poll reads it), not read forever.
      reads = 0;
      const t1 = Date.now();
      assert.equal(await copy.readNow(LEADER, ['0x' + 'ab'.repeat(32)], { forMs: 1200 }), 0);
      assert.ok(reads >= 2 && reads <= 3 && Date.now() - t1 < 4000);

      // A read of the trader under way: the feed's waits for it and reads after; the poll's skips it.
      // The other read's lease on the trader's row (lib/readLease.js), not a connection kept for the read (#203 review).
      await db.query(`UPDATE polymarket_copy_leaders SET reading_until = now() + interval '1 minute', reading_by = gen_random_uuid() WHERE leader = $1`, [LEADER]);
      try {
        assert.equal(await copy.watchOne(LEADER), null);
        reads = 0;
        assert.equal(await copy.readNow(LEADER, ['0x' + 'cd'.repeat(32)], { forMs: 600 }), 0);
        assert.equal(reads, 0, 'nothing read while another read of them held the lease');
        // A lease its holder never gave back (the process stopped) lapses.
        await db.query(`UPDATE polymarket_copy_leaders SET reading_until = now() - interval '1 second' WHERE leader = $1`, [LEADER]);
        assert.notEqual(await copy.watchOne(LEADER), null, 'the lapsed lease is taken');
        assert.equal((await db.query('SELECT reading_until FROM polymarket_copy_leaders WHERE leader = $1', [LEADER])).rows[0].reading_until, null, 'and given back');
        // The read holds no connection of its own: it runs with a single one free in the pool.
        const pool = db.getPool();
        const held = [];
        try {
          while (held.length < pool.options.max - 1) held.push(await pool.connect());
          const done = await Promise.race([copy.watchOne(LEADER).then(() => true), new Promise(r => setTimeout(() => r(false), 5000))]);
          assert.equal(done, true, 'read with one connection free');
        } finally { held.forEach(c => c.release()); }
      } finally { await db.query('UPDATE polymarket_copy_leaders SET reading_until = NULL, reading_by = NULL WHERE leader = $1', [LEADER]); }
    } finally { pm.trades = realTrades; }

    // The poll's pace: every POLYMARKET_COPY_POLL_MS (15 s), or every POLYMARKET_COPY_BACKSTOP_MS (30 s) for a trader read
    // since the feed went live.
    const env = require('../src/config/env');
    const coverage = require('../src/lib/feedCoverage');
    const checked = async ago => { await db.query(`UPDATE polymarket_copy_leaders SET checked_at = now() - make_interval(secs => $2) WHERE leader = $1`, [LEADER, ago]); };
    const readAt = async () => (await db.query('SELECT checked_at FROM polymarket_copy_leaders WHERE leader = $1', [LEADER])).rows[0].checked_at.getTime();
    const ticks = async (ago, covered) => {
      await checked(ago);
      const before = await readAt();
      // Each trader covered from the pass that subscribed them; `covered` alone: the feed's live and took them in then.
      stream.covering = async () => (covered === null ? null : coverage.view(covered.since ?? covered, [[LEADER, covered.taken ?? covered]]));
      await copy.tick();
      return (await readAt()) !== before;
    };
    assert.equal(await ticks(20, null), true, 'the feed down: read every 15 seconds');
    assert.equal(await ticks(20, Date.now() - 60_000), false, 'the feed live since before their last read: not yet');
    assert.equal(await ticks(env.polymarketCopyBackstopMs / 1000 + 2, Date.now() - 600_000), true, 'the backstop: read every 30 seconds');
    assert.equal(await ticks(20, Date.now() - 5_000), true, 'the feed live only since after their last read: the poll\'s pace');
    stream.covering = async () => coverage.view(Date.now() - 600_000, []);
    await checked(20);
    const before = await readAt();
    await copy.tick();
    assert.notEqual(await readAt(), before, 'live, but the trader not subscribed yet (followed since the last pass): the poll\'s pace');
    assert.equal(await ticks(20, { since: Date.now() - 600_000, taken: Date.now() - 5_000 }), true, 'subscribed only after their last read: the poll\'s pace');

    const d = await copy.delays();
    assert.deepEqual(d.seen.map(x => x.via).sort(), ['poll', 'stream']);
    assert.ok(d.seen.every(x => x.signals > 0 && x.p50_s >= 0));
    assert.equal(typeof d.placed.orders, 'number');
    assert.match(d.source, /polymarket_copy_signals/);
  });

  await t.test('copied from the fill: recorded and copied at once, its market named by its token, then checked by the Data API', async () => {
    await db.query(`UPDATE polymarket_copy_follows SET status = 'active', automatic = true WHERE id = $1`, [follow.id]);
    const realTrades = pm.trades; const realByToken = pm.marketByToken;
    const named = [];
    pm.marketByToken = async id => { named.push(id); return id === ASSET ? { slug: 'alpha', question: 'Will alpha happen?', conditionId: '0xcond', outcomes: '["Yes","No"]', clobTokenIds: JSON.stringify([ASSET, '2']), events: [{ slug: 'alpha-event' }] } : null; };
    let reads = 0; let shown = [];
    pm.trades = async () => { reads++; return { trades: [...(reads >= 2 ? shown : []), ...leaderTrades], complete: true }; };
    t.after(() => { pm.trades = realTrades; pm.marketByToken = realByToken; });
    const tx = `0x${'f1'.repeat(32)}`;
    // Two of the trader's fills in one transaction (their order crossed two resting ones), the same log pushed twice.
    const fills = [
      { key: `${tx}:1`, tx, side: 0, token: ASSET, making: '60000000', taking: '120000000', at: now() },
      { key: `${tx}:2`, tx, side: 0, token: ASSET, making: '40000000', taking: '80000000', at: now() },
      { key: `${tx}:2`, tx, side: 0, token: ASSET, making: '40000000', taking: '80000000', at: now() },
    ];
    shown = [{ ...trade('BUY', 200, 0.5, 4), transaction_hash: tx }];
    const ordersBefore = (await db.query('SELECT count(*)::int AS n FROM polymarket_copy_orders')).rows[0].n;
    const t0 = Date.now();
    assert.equal(await copy.readNow(LEADER, [tx], { fills }), 1);
    const { rows: [sig] } = await db.query('SELECT * FROM polymarket_copy_signals WHERE tx_hash = $1', [tx]);
    assert.equal(sig.via, 'fill');
    assert.equal(Number(sig.shares), 200); assert.equal(Number(sig.usd), 100); assert.equal(Number(sig.price), 0.5);
    assert.equal(sig.slug, 'alpha'); assert.equal(sig.event_slug, 'alpha-event'); assert.equal(sig.outcome, 'Yes'); assert.equal(sig.title, 'Will alpha happen?'); assert.equal(sig.condition_id, '0xcond');
    assert.deepEqual(named, [ASSET]);
    // Copied from the fill (an alert, and the automatic copy's row), before the Data API had shown it.
    const { rows: alerts } = await db.query(`SELECT * FROM monitor_alerts WHERE kind = 'polymarket_copy' AND dedupe_key = $1`, [`pmcopy:${sig.id}`]);
    assert.equal(alerts.length, 1);
    const { rows: copied } = await db.query('SELECT * FROM polymarket_copy_orders WHERE signal_id = $1', [sig.id]);
    assert.equal(copied.length, 1, 'the automatic copy was handled from the fill');
    assert.ok((await db.query('SELECT count(*)::int AS n FROM polymarket_copy_orders')).rows[0].n === ordersBefore + 1);
    // Then the Data API: read until it showed the trade (the fill's check), which kept its block time; not counted again.
    assert.equal(reads, 2);
    assert.ok(Date.now() - t0 >= 1900, 'its first read a second after the fill, then each second');
    assert.ok(sig.confirmed_at, 'confirmed by the Data API');
    assert.ok(Number(sig.traded_at) <= now() - 3, 'the Data API\'s block time, earlier than when the log arrived');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM polymarket_copy_signals WHERE tx_hash = $1', [tx])).rows[0].n, 1);

    // The Data API shows the same transaction as another outcome as well: recorded, not alerted or copied again.
    const alertsBefore = (await db.query(`SELECT count(*)::int AS n FROM monitor_alerts WHERE kind = 'polymarket_copy'`)).rows[0].n;
    leaderTrades = [{ ...trade('BUY', 50, 0.3), transaction_hash: tx, token_id: '2', outcome: 'No', condition_id: '0xcond' }, ...leaderTrades];
    assert.equal(await copy.watch(LEADER), 0);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM polymarket_copy_signals WHERE tx_hash = $1', [tx])).rows[0].n, 2);
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM monitor_alerts WHERE kind = 'polymarket_copy'`)).rows[0].n, alertsBefore);
    // Another market in the same transaction is another trade: copied as usual (#203 review).
    leaderTrades = [{ ...trade('BUY', 200, 0.5), transaction_hash: tx, token_id: '3', outcome: 'Yes', condition_id: '0xother', slug: 'beta' }, ...leaderTrades];
    assert.equal(await copy.watch(LEADER), 1);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM polymarket_copy_signals WHERE tx_hash = $1', [tx])).rows[0].n, 3);
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM monitor_alerts WHERE kind = 'polymarket_copy'`)).rows[0].n, alertsBefore + 1);
    leaderTrades = leaderTrades.slice(2);

    // A fill whose market Gamma can't name: left to the Data API, recorded once it shows it.
    const tx2 = `0x${'f2'.repeat(32)}`;
    reads = 0; shown = [{ ...trade('BUY', 10, 0.4), transaction_hash: tx2 }];
    await copy.readNow(LEADER, [tx2], { fills: [{ key: `${tx2}:1`, tx: tx2, side: 0, token: '2', making: '4000000', taking: '10000000', at: now() }] });
    assert.equal((await db.query('SELECT via FROM polymarket_copy_signals WHERE tx_hash = $1', [tx2])).rows[0].via, 'stream');

    // Switched off (POLYMARKET_COPY_FROM_FILLS=false): only what the Data API shows.
    const env = require('../src/config/env');
    env.polymarketCopyFromFills = false;
    try {
      const tx3 = `0x${'f3'.repeat(32)}`;
      reads = 0; shown = [{ ...trade('SELL', 5, 0.6), transaction_hash: tx3 }];
      named.length = 0;
      await copy.readNow(LEADER, [tx3], { fills: [{ key: `${tx3}:1`, tx: tx3, side: 1, token: ASSET, making: '5000000', taking: '3000000', at: now() }] });
      assert.equal((await db.query('SELECT via FROM polymarket_copy_signals WHERE tx_hash = $1', [tx3])).rows[0].via, 'stream');
      assert.deepEqual(named, [], 'Gamma not asked');
    } finally { env.polymarketCopyFromFills = true; }

    // The delays count a fill once it's confirmed; one the Data API never showed, 10 minutes on, is named.
    await db.query(
      `INSERT INTO polymarket_copy_signals (leader, side, token_id, price, shares, usd, traded_at, tx_hash, via, created_at)
       VALUES ($1, 'BUY', $2, 0.5, 10, 5, $3, $4, 'fill', now() - interval '11 minutes')`, [LEADER, ASSET, now() - 660, `0x${'f4'.repeat(32)}`]);
    const d = await copy.delays();
    assert.ok(d.seen.find(x => x.via === 'fill')?.signals === 1, 'the confirmed fill only');
    assert.equal(d.unconfirmed, 1);
    assert.equal(d.unconfirmed_sent, 0, 'no copy order was sent for it');
    // A copy order with its hash kept, but whose signing failed, wasn't sent; one signed may have been (#206 review).
    const { rows: [sg4] } = await db.query('SELECT id FROM polymarket_copy_signals WHERE tx_hash = $1', [`0x${'f4'.repeat(32)}`]);
    const { rows: [co4] } = await db.query(
      `INSERT INTO polymarket_copy_orders (id, account_id, follow_id, signal_id, side, asset_id, status, order_hash, unknown_at)
       SELECT gen_random_uuid(), account_id, id, $1, 'BUY', $2, 'unknown', $3, now() FROM polymarket_copy_follows WHERE id = $4 RETURNING id`, [sg4.id, ASSET, `0x${'a4'.repeat(32)}`, follow.id]);
    assert.equal((await copy.delays()).unconfirmed_sent, 0, 'a hash, but never signed: not sent');
    await db.query('UPDATE polymarket_copy_orders SET signed_at = now() WHERE id = $1', [co4.id]);
    assert.equal((await copy.delays()).unconfirmed_sent, 1, 'signed: maybe sent');
  });
});
