/**
 * GMX second audit, GX2-7: a follow's stop-loss is accepted up to 100 / leverage (gmx/copy.js checkSettings), the move
 * that loses all of the collateral. GMX liquidates well before that: once what's left of the collateral is under the
 * market's minimum collateral factor of the size (MIN_COLLATERAL_FACTOR in its DataStore, which orders.js already
 * reads), before its closing fee too. A stop-loss between the two is never reached: the copy is liquidated first (the
 * whole collateral gone, and GMX's liquidation fee). docs/GMX.md: the follow's stop-loss is "set below liquidation at
 * the cap". Used by one-tap copies, automatic copies (auto.js) and their stop-losses alike.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('./helpers/gmxAudit2').install();
const DB = process.env.TEST_DATABASE_URL;

test.after(() => DB && T.db.getPool().end());

test('GX2-7: a stop-loss GMX\'s liquidation comes before is accepted as one', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async () => {
  const acct = await T.freshDb();
  const copy = require('../src/gmx/copy');
  const lev = 20;
  const sl = 4.9; // under 100 / 20 = 5, as checkSettings asks
  let r;
  try { r = await copy.follow(acct, { leader: T.L, collateral_usdc: 100, max_leverage: lev, stop_loss_pct: sl }); } catch (err) { r = err; }

  // GMX's ETH market: the minimum collateral factor GMX's DataStore holds for it (0.5% here: GMX allows 200×).
  const s = await require('../src/gmx/chain').settings({ market: T.ETH_MARKET });
  const mcf = Number(s.MIN_COLLATERAL_FACTOR * 10000n / T.C.PRECISION) / 100; // percent of the size
  const liq = 100 / lev - mcf; // the price move that leaves less than that of collateral, before GMX's fees
  assert.ok(r instanceof Error, `a ${sl}% stop-loss at up to ${lev}× is accepted (follow ${r?.follow?.id}), though GMX liquidates a ${lev}× ETH copy after a ${liq.toFixed(2)}% move (1/${lev} less its ${mcf}% minimum collateral factor, before its fees): the stop-loss would never be reached`);
});
