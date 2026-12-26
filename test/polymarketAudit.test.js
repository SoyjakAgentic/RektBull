/**
 * Regression tests from the Polymarket automatic and copy trading audit (PM-1 to PM-3). Each of the audit's proofs
 * failed on main at 8c80479 and passes with its fix; the last two pin what the fixes keep (a refusal is still one, and
 * the emergency stop holds buys, never a sale of what copying bought). Polymarket is a stand-in, as in polymarketAuto.test.js and polymarketCopy.test.js;
 * keys are made at run time. Needs TEST_DATABASE_URL (the schema is dropped and rebuilt).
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
const stops = require('../src/admin/stops');

const ASSET = '94559586571241563470235664821564670251180951772614764383113614156422396181162'; // "Yes"
const OTHER = '2'; // "No", the same market's other outcome

test('Polymarket audit regressions', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  settings.reset();
  auto.setSignerForTests(sessionKey);

  const now = () => Math.floor(Date.now() / 1000);
  const endDate = new Date(Date.now() + 10 * 86400000).toISOString();
  const book = { asset_id: ASSET, position_system: 'ctf', neg_risk: false, tick_size: '0.01', min_order_size: '5', bids: [{ price: 0.5, size: 400 }, { price: 0.45, size: 400 }], asks: [{ price: 0.52, size: 500 }, { price: 0.6, size: 500 }], best_bid: 0.5, best_ask: 0.52 };
  const real = { trades: pm.trades, context: desk.context, positionsFor: markets.positionsFor, book: pm.book, market: pm.market, get: pm.http.get, post: pm.http.post, sharesOf: pmWallets.sharesOf };
  t.after(() => {
    Object.assign(pm, { trades: real.trades, book: real.book, market: real.market });
    Object.assign(pm.http, { get: real.get, post: real.post });
    desk.context = real.context; markets.positionsFor = real.positionsFor; pmWallets.sharesOf = real.sharesOf;
  });

  // Stand-in Polymarket. Trades by wallet; positions by wallet (asset -> shares); the trader's shares on Polygon unread.
  const tradesOf = new Map();
  const positions = new Map();
  pm.trades = async user => ({ trades: tradesOf.get(String(user).toLowerCase()) || [], complete: true });
  markets.positionsFor = async w => ({ positions: [...(positions.get(String(w).toLowerCase()) || new Map())].map(([asset_id, size]) => ({ asset_id, size })), totals: {} });
  pmWallets.sharesOf = async () => { throw new Error('not read in this test'); };
  desk.context = async () => ({ book, market: { platform_fee: null, end_date: endDate, accepting_orders: true, liquidity_usd: 20000 } });

  // The CLOB: RektBull's key's credentials, the order post (reply() decides the HTTP answer), and the order read-back.
  const sent = [];
  let reply = body => ({ status: 200, data: { success: true, orderID: `0xorder${sent.length}`, status: 'matched', makingAmount: body.order.makerAmount, takingAmount: body.order.takerAmount } });
  const readBack = new Map(); // order hash -> Polymarket's own record of it
  pm.http.get = async url => {
    if (url.endsWith('/auth/derive-api-key')) return { status: 200, data: { apiKey: 'rk-key', secret: Buffer.from('s3cret').toString('base64'), passphrase: 'pp' } };
    const m = /\/data\/order\/(0x[0-9a-f]{64})$/i.exec(url);
    if (m && readBack.has(m[1].toLowerCase())) return { status: 200, data: readBack.get(m[1].toLowerCase()) };
    return { status: 404, data: {} };
  };
  pm.http.post = async (url, raw) => { const body = JSON.parse(raw); sent.push(body); return reply(body); };

  let txn = 0;
  const trade = (side, size, price, ago = 0) => ({ transaction_hash: `0x${(++txn).toString(16).padStart(64, '0')}`, side, size, price, timestamp: now() - ago, token_id: ASSET, slug: 'alpha', event_slug: 'alpha-event', outcome: 'Yes', title: 'Will alpha happen?' });

  /** A user with an active Session Key ($40 an order, $70 a day) following `leader` automatically, $30 a copy. */
  async function copier(leader, { ai = false } = {}) {
    const owner = ethers.Wallet.createRandom();
    const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING *', [owner.address.toLowerCase()]);
    acct.sw = acct.wallet;
    const wallet = pmWallets.depositWalletAddress(owner.address).toLowerCase();
    const { rows: [sess] } = await db.query(
      `INSERT INTO polymarket_sessions (id, account_id, signer, wallet, session_signer, valid_until, stop_at, max_order_usd, max_day_usd, status, country, ai_entries)
       VALUES ($1, $2, $3, $4, $5, $6, now() + interval '30 days', 40, 70, 'active', 'MX', $7) RETURNING *`,
      [crypto.randomUUID(), acct.id, acct.wallet, wallet, sessionKey.address.toLowerCase(), now() + 170 * 86400, ai]);
    let follow = null;
    if (leader) {
      follow = (await copy.follow(acct, { leader, automatic: true, order_usd: 30 })).follow;
      await copy.watch(leader); // the first read: from now on
    }
    return { acct, sess, wallet, follow };
  }
  const ordersOf = async followId => (await db.query('SELECT * FROM polymarket_copy_orders WHERE follow_id = $1 ORDER BY created_at, id', [followId])).rows;

  await t.test('PM-1: a 5xx answer to a posted copy buy is taken as a refusal; the buy is uncounted and the 24-hour limit is passed', async () => {
    const LEADER = '0x' + '1a'.repeat(20);
    const { sess, follow } = await copier(LEADER);
    // What Polymarket really filled, whatever its gateway answered. Here every order posted fills in full.
    let spent = 0;
    const answered = reply;
    reply = body => {
      spent += Number(body.order.makerAmount) / 1e6;
      if (sent.length === 1) {
        // The order reached the matching engine and filled; the answer is lost on the way back (a gateway's 502).
        return { status: 502, data: '<html><head><title>502 Bad Gateway</title></head></html>' };
      }
      return answered(body);
    };
    const n0 = sent.length;
    tradesOf.set(LEADER, [trade('BUY', 200, 0.5)]);
    await copy.watch(LEADER);
    const [first] = await ordersOf(follow.id);
    // Polymarket's own record of it, as auto.reconcile() would read it by its hash.
    readBack.set(first.order_hash.toLowerCase(), { id: first.order_hash, status: 'MATCHED', size_matched: '57.69', price: '0.52', side: 'BUY' });
    await auto.reconcile();
    for (let i = 0; i < 3; i++) {
      tradesOf.set(LEADER, [trade('BUY', 200, 0.5), ...tradesOf.get(LEADER)]);
      await copy.watch(LEADER);
    }
    reply = answered;
    const rows = await ordersOf(follow.id);
    const posted = sent.length - n0;
    assert.ok(spent <= Number(sess.max_day_usd) + 1e-9,
      `the key spent $${spent} of the user's money in ${posted} orders, past their $${Number(sess.max_day_usd)} 24-hour limit (rows: ${rows.map(r => `${r.status} $${r.filled_usd ?? r.amount_usd}`).join(', ')})`);
    assert.notEqual((await db.query('SELECT status FROM polymarket_copy_orders WHERE id = $1', [first.id])).rows[0].status, 'failed',
      'an order Polymarket may have filled is never recorded as failed (and so never read back)');
  });

  await t.test('PM-1 (the AI\'s entries): a 5xx answer to an automatic entry is recorded as failed and counted as $0 against the 24-hour limit', async () => {
    const { acct, sess } = await copier(null, { ai: true });
    await db.query(`INSERT INTO passes (account_id, product, starts_at, ends_at) VALUES ($1, 'pro_30d', now(), now() + interval '30 days')`, [acct.id]);
    await settings.set('forecasts', { polymarket: true, polymarket_auto: true }, { wallet: '0xadmin', action: 'forecasts', reason: 'test' });
    const { rows: [fc] } = await db.query(`INSERT INTO ai_forecasts (venue, stage, market, question, outcome, asset_id, ai_prob, market_prob, confidence, reasoning, sources, model, cost_usd)
      VALUES ('polymarket', 'research', 'alpha', 'Will alpha happen?', 'Yes', $1, 0.7, 0.52, 'high', 'r', '[]', 'm', 0.1) RETURNING id`, [ASSET]);
    const answered = reply;
    reply = () => ({ status: 504, data: '' }); // a gateway timeout: the order may well have reached the book
    try {
      const row = await auto.place(sess, { id: fc.id, market: 'alpha' }, { side: 'Yes', assetId: ASSET, priceLimit: 0.6 });
      assert.ok(row && row.order_hash, 'it was signed and posted');
      assert.ok(await auto.usedToday(sess.id) >= Number(row.amount_usd),
        `an entry whose outcome isn't known counts at its full amount ($${Number(row.amount_usd)}), but it was recorded '${row.status}' and counts $${await auto.usedToday(sess.id)}`);
    } finally { reply = answered; }
  });

  await t.test('PM-1 (an answer that doesn\'t say what filled): \'matched\' with no amounts is recorded as unfilled, $0', async () => {
    const LEADER = '0x' + '1e'.repeat(20);
    const { sess, follow } = await copier(LEADER);
    const answered = reply;
    reply = () => ({ status: 200, data: { success: true, orderID: '0xorder', status: 'matched' } }); // it matched; how much isn't said
    try {
      tradesOf.set(LEADER, [trade('BUY', 200, 0.5)]);
      await copy.watch(LEADER);
    } finally { reply = answered; }
    const [row] = await ordersOf(follow.id);
    assert.ok(await auto.usedToday(sess.id) >= Number(row.amount_usd),
      `Polymarket said it matched, yet it was recorded '${row.status}' with $${Number(row.filled_usd)} filled and ${Number(row.filled_shares)} shares, and counts $${await auto.usedToday(sess.id)} of the 24-hour limit`);
  });

  await t.test('PM-2: the automatic-trading emergency stop doesn\'t stop automatic Polymarket copies', async () => {
    const LEADER = '0x' + '1b'.repeat(20);
    const { follow } = await copier(LEADER);
    await stops.set('auto_trading', true, { wallet: '0xadmin', reason: 'test' });
    try {
      const n0 = sent.length;
      tradesOf.set(LEADER, [trade('BUY', 200, 0.5)]);
      await copy.watch(LEADER);
      const rows = await ordersOf(follow.id);
      assert.equal(sent.length, n0, `the stop is on, yet RektBull's key signed and sent ${sent.length - n0} automatic buy(s) (${rows.map(r => r.status).join(', ')})`);
    } finally {
      await stops.set('auto_trading', false, { wallet: '0xadmin', reason: 'test' });
    }
  });

  // From here the desk's own context (desk.context) reads the book and market from the stand-in CLOB and Gamma.
  const gamma = { id: '1', slug: 'alpha', question: 'Will alpha happen?', conditionId: '0xcond', outcomes: '["Yes","No"]', outcomePrices: '["0.52","0.48"]', clobTokenIds: JSON.stringify([ASSET, OTHER]), active: true, closed: false, acceptingOrders: true, orderPriceMinTickSize: 0.01, orderMinSize: 5, endDate, liquidityNum: 20000 };
  // A wrong (or hostile) /book answer: asked for ASSET's book, it names the other outcome.
  const wrongBook = { ...book, asset_id: OTHER, market: '0xcond', bids: book.bids.map(x => ({ price: String(x.price), size: String(x.size) })), asks: book.asks.map(x => ({ price: String(x.price), size: String(x.size) })) };

  await t.test('PM-3: the token RektBull\'s key signs a copy buy for is the one the CLOB\'s book answer names, not the trader\'s', async () => {
    const LEADER = '0x' + '1c'.repeat(20);
    const { follow } = await copier(LEADER);
    desk.context = real.context;
    pm.market = async () => gamma;
    pm.book = async () => wrongBook;
    try {
      const n0 = sent.length;
      tradesOf.set(LEADER, [trade('BUY', 200, 0.5)]);
      await copy.watch(LEADER);
      const [row] = await ordersOf(follow.id);
      assert.equal(row.asset_id, ASSET, 'recorded as a copy of the trader\'s outcome');
      const order = sent.slice(n0)[0]?.order;
      assert.ok(!order || order.tokenId === ASSET, `copying the trader's buy of ${ASSET.slice(0, 8)}…, RektBull's key signed and sent a buy of token ${order?.tokenId}`);
    } finally {
      desk.context = async () => ({ book, market: { platform_fee: null, end_date: endDate, accepting_orders: true, liquidity_usd: 20000 } });
      pm.book = real.book; pm.market = real.market;
    }
  });

  await t.test('PM-3 (sales): following an exit, the key can sell shares of another outcome the user holds, which copying never bought', async () => {
    const LEADER = '0x' + '1d'.repeat(20);
    const { sess, wallet, follow } = await copier(LEADER);
    // Copying bought 50 "Yes" shares for this trader a minute ago; the user holds 500 "No" shares of their own.
    await db.query(`INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, side, market, asset_id, outcome, amount_usd, price_limit, status, filled_usd, filled_shares, order_hash, signed_at, created_at)
      VALUES ($1, $2, $3, $4, 'BUY', 'alpha', $5, 'Yes', 26, 0.53, 'filled', 26, 50, $6, now() - interval '1 minute', now() - interval '1 minute')`,
    [crypto.randomUUID(), sess.account_id, follow.id, sess.id, ASSET, '0x' + 'ee'.repeat(32)]);
    positions.set(wallet, new Map([[ASSET, 50], [OTHER, 500]]));
    desk.context = real.context;
    pm.market = async () => gamma;
    pm.book = async () => wrongBook;
    try {
      const n0 = sent.length;
      tradesOf.set(LEADER, [trade('SELL', 100, 0.5)]); // the trader sold out
      await copy.watch(LEADER);
      const wrong = sent.slice(n0).map(b => b.order).filter(o => o.tokenId !== ASSET);
      assert.deepEqual(wrong.map(o => `${o.side} ${Number(o.makerAmount) / 1e6} shares of token ${o.tokenId}`), [],
        'following the trader\'s sale of "Yes", RektBull\'s key sold shares of "No", which copying never bought');
    } finally {
      desk.context = async () => ({ book, market: { platform_fee: null, end_date: endDate, accepting_orders: true, liquidity_usd: 20000 } });
      pm.book = real.book; pm.market = real.market;
    }
  });

  await t.test('PM-1 (kept): Polymarket\'s own refusal (a 4xx) is still a refusal: failed, counted $0, never read back', async () => {
    const LEADER = '0x' + '1f'.repeat(20);
    const { sess, follow } = await copier(LEADER);
    const answered = reply;
    reply = () => ({ status: 400, data: { success: false, errorMsg: 'not enough balance / allowance' } });
    try {
      tradesOf.set(LEADER, [trade('BUY', 200, 0.5)]);
      await copy.watch(LEADER);
    } finally { reply = answered; }
    const [row] = await ordersOf(follow.id);
    assert.equal(row.status, 'failed');
    assert.match(row.error, /not enough balance/);
    assert.equal(await auto.usedToday(sess.id), 0);
  });

  await t.test('PM-2 (the owner\'s choice): the emergency stop holds copied buys, not a copied sale of what copying bought', async () => {
    const LEADER = '0x' + '2a'.repeat(20);
    const { sess, wallet, follow } = await copier(LEADER);
    await db.query(`UPDATE polymarket_copy_follows SET follow_sells = true WHERE id = $1`, [follow.id]);
    await db.query(`INSERT INTO polymarket_copy_orders (id, account_id, follow_id, session_id, side, market, asset_id, outcome, amount_usd, price_limit, status, filled_usd, filled_shares, order_hash, signed_at, created_at)
      VALUES ($1, $2, $3, $4, 'BUY', 'alpha', $5, 'Yes', 26, 0.53, 'filled', 26, 50, $6, now() - interval '1 minute', now() - interval '1 minute')`,
    [crypto.randomUUID(), sess.account_id, follow.id, sess.id, ASSET, '0x' + 'ef'.repeat(32)]);
    positions.set(wallet, new Map([[ASSET, 50]]));
    await stops.set('auto_trading', true, { wallet: '0xadmin', reason: 'test' });
    try {
      const n0 = sent.length;
      tradesOf.set(LEADER, [trade('SELL', 100, 0.5)]); // the trader sold out
      await copy.watch(LEADER);
      const out = sent.slice(n0).map(b => b.order);
      assert.equal(out.length, 1, 'the sale went out under the stop');
      assert.deepEqual([out[0].tokenId, out[0].side], [ASSET, 'SELL'], 'a SELL of the outcome copying bought');
      tradesOf.set(LEADER, [trade('BUY', 200, 0.5), ...tradesOf.get(LEADER)]);
      await copy.watch(LEADER);
      assert.equal(sent.length, n0 + 1, 'and the trader\'s next buy wasn\'t copied');
    } finally {
      await stops.set('auto_trading', false, { wallet: '0xadmin', reason: 'test' });
    }
  });
});
