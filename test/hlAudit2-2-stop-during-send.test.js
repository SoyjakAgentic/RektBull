/**
 * HL2-2: an automatic open already being checked when the user stops automatic trading (or stops copying the trader it
 * copies, or unlinks the wallet) is still signed and sent. execute() reads the grant once, at its start, and never the
 * follow; signed() re-reads only the terms' issuedAt. Aster and Polymarket hold the grant and the follow (FOR SHARE)
 * until the venue answers (OPEN_ITEMS 9, "Built 22 December 2026"); Hyperliquid doesn't. Fails on c16e8b01.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const { DB, setup, opensSent, row } = require('./helpers/hlAudit2');
const auto = require('../src/hyperliquid/auto');
const copy = require('../src/hyperliquid/copy');

test.after(() => DB && require('../src/config/db').getPool().end());

test('HL2-2a: "Stop automatic trading" while an open is being checked: nothing is signed or sent', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const open = await auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 200, leverage: 2, stop_loss_pct: 5 });
  // The user presses "Stop automatic trading" (or /stopauto) while the trade service is reading the account.
  let revoked = null;
  s.onAccountRead = async () => { revoked = await auto.revoke(s.acct, {}); };
  await auto.tick();
  assert.equal(revoked?.revoked, true, 'the stop landed while the open was being checked');
  const r = await row(s, open.id);
  assert.equal(opensSent(s).length, 0, `no open is sent after the user stopped automatic trading (the open ended ${r.status}: ${r.error})`);
});

test('HL2-2b: stopping a follow while its copy is being checked: the copy isn\'t opened', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const leader = ethers.Wallet.createRandom().address.toLowerCase();
  s.held[leader] = [];
  const { follow } = await copy.follow(s.acct, { leader, trade_usd: 100, max_leverage: 2, stop_loss_pct: 5 });
  s.held[leader] = [{ type: 'oneWay', position: { coin: 'BTC', szi: '1', entryPx: '65400', positionValue: '65400', unrealizedPnl: '0', liquidationPx: null, marginUsed: '1', leverage: { type: 'isolated', value: 2 }, maxLeverage: 40, cumFunding: { sinceOpen: '0' } } }];
  await copy.watch(leader);
  const { rows: [q] } = await s.db.query(`SELECT * FROM hl_auto_intents WHERE follow_id = $1 AND side = 'long'`, [follow.id]);
  assert.ok(q, 'the copy was queued');
  // The user stops copying this trader while the trade service checks the copy.
  let stopped = null;
  s.onAccountRead = async () => { stopped = await copy.stop(s.acct, follow.id); };
  await auto.tick();
  assert.equal(stopped?.follow.status, 'stopped', 'the stop landed while the copy was being checked');
  const r = await row(s, q.id);
  assert.equal(opensSent(s).length, 0, `no copy is opened after the user stopped copying (the copy ended ${r.status}: ${r.error})`);
});
