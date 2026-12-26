/**
 * GMX second audit, GX2-10: a Hyperliquid copy onto GMX picks the deepest GMX market for the coin among all of GMX's
 * (gmx/hlCopy.js marketFor), not among the terms' markets; queueHl then refuses it ("That GMX market isn't one your
 * terms allow") and the copy is skipped, though the terms allow another GMX market for that coin. docs/GMX.md: "the
 * deepest on the copy's side when GMX has several, in the terms' markets; none, and it isn't copied".
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('./helpers/gmxAudit2').install();
const DB = process.env.TEST_DATABASE_URL;

test.after(() => DB && T.db.getPool().end());

test('GX2-10: a coin GMX lists in two markets is skipped when the deeper one isn\'t in the terms', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async () => {
  const { db, held, hlPos, ETH_MARKET } = T;
  const acct = await T.freshDb();
  await T.activeGrant(acct, { max_trade_usd: 400, markets: [ETH_MARKET] });
  // GMX lists ETH in a second market with USDC collateral, deeper on the long side, that the terms don't name.
  const markets = require('../src/gmx/markets');
  const read = markets.read;
  const OTHER = '0x' + '77'.repeat(20);
  markets.read = async (...a) => {
    const list = await read.apply(markets, a);
    const eth = list.find(m => m.market === ETH_MARKET);
    return [...list, { ...eth, market: OTHER, name: 'ETH/USD [WSTETH-USDC]', liquidity_long_usd: eth.liquidity_long_usd * 10 }];
  };
  try {
    const copy = require('../src/hyperliquid/copy');
    const { follow: f } = await copy.follow(acct, { leader: T.L, venue: 'gmx', trade_usd: 400, max_leverage: 5, stop_loss_pct: 5 });
    held[T.L] = [hlPos('ETH', 2, 2000, 3)];
    await copy.watch(T.L);
    const { rows: [t] } = await db.query('SELECT * FROM hl_copy_trades WHERE follow_id = $1', [f.id]);
    assert.equal(t.status, 'open', `copied into the terms' ETH market (${ETH_MARKET}), the only one they allow: the copy was ${t.status} ("${t.reason}")`);
  } finally { markets.read = read; }
});
