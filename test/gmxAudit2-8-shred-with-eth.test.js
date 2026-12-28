/**
 * GMX second audit, GX2-8: a key holding the user's ETH is shredded when its terms were never signed. prepare()
 * returns the approval (the wallet's multicall that sends `float_wei` of ETH to the key and adds it on GMX) before any
 * terms exist; the signing service sweeps only under signed terms, so cleanup() skips the sweep for a grant without
 * terms_issued_at and falls through to shred(g): the key, and the ETH on it, are gone for good. CLAUDE.md: "what's
 * left goes back to their wallet when the grant ends".
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('./helpers/gmxAudit2').install();
const DB = process.env.TEST_DATABASE_URL;

test.after(() => DB && T.db.getPool().end());

test('GX2-8: an approval sent without terms: the key is shredded with the user\'s ETH on it', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async () => {
  const { auto, db, signer, rpc, SUB, ethers } = T;
  const acct = await T.freshDb();
  const prep = await auto.prepare(acct, { max_trade_usd: 500, max_day_usd: 2000, max_leverage: 5, days: 7, float_eth: 0.003 });
  // The approval (which sends the key 0.003 ETH) is given only once the terms are signed (signTerms).
  assert.equal(prep.approval, undefined, 'prepare() hands out no approval before the terms are signed');

  // A wallet sends one built without them all the same: the key holds the user's 0.003 ETH, and is on GMX.
  const read = rpc.evmRpc;
  rpc.evmRpc = async (chain, method, params) => (method === 'eth_getBalance' && String(params[0]).toLowerCase() === SUB ? ethers.toQuantity(3n * 10n ** 15n) : read(chain, method, params));
  try {
    // A day on, never turned on: ended as never approved, and retired.
    await db.query(`UPDATE gmx_auto_grants SET created_at = now() - interval '25 hours' WHERE id = $1`, [prep.grant.id]);
    await auto.cleanup();
    await auto.cleanup();
  } finally { rpc.evmRpc = read; }
  const { rows: [g] } = await db.query('SELECT status, end_reason, sweep_tx, shredded_at FROM gmx_auto_grants WHERE id = $1', [prep.grant.id]);
  assert.equal(g.status, 'ended');
  assert.equal(g.shredded_at, null, `a key holding the user's 0.003 ETH isn't shredded before it's swept back (ended "${g.end_reason}", swept by ${g.sweep_tx}, shred asked ${signer.shredded.length}×)`);
});
