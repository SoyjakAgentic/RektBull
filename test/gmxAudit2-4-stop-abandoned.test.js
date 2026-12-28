/**
 * GMX second audit, GX2-4: a copy's stop-loss was given up for good after 30 minutes of waiting (auto.js execute,
 * CLOSE_WAIT_MS applied to 'stop' as to 'close'), and it waited whenever GMX's indexer was over 40 blocks (about 10
 * seconds) behind the chain (reducedSince), even when every block since the copy executed can be read from GMX's
 * EventEmitter itself, as reducedSince already does past the indexer's height. Opens don't read the indexer, so new
 * copies went on being opened while their stop-losses were failed: an indexer outage of half an hour left every copy
 * opened in it without a stop-loss, and nothing told the user (fail() records it only).
 * Fixed: a position changed within LOGS_ONLY_BLOCKS is read from the chain's logs alone while the indexer is behind; a
 * stop-loss keeps trying while its grant is on; and no new copy is opened while an earlier one's stop-loss waits.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('./helpers/gmxAudit2').install();
const DB = process.env.TEST_DATABASE_URL;

test.after(() => DB && T.db.getPool().end());

test('GX2-4a: behind a slow indexer, a copy\'s stop-loss is sized from the chain\'s own logs and placed', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async () => {
  const { auto, signer, node, squid, chainState, position, e30 } = T;
  const acct = await T.freshDb();
  await T.activeGrant(acct);
  await require('../src/gmx/copy').follow(acct, { leader: T.L, collateral_usdc: 100, max_leverage: 5, stop_loss_pct: 5, automatic: true });
  await T.signal('open');
  const [open] = (await auto.queueRecent([T.L])).filter(r => r.kind === 'open');
  await auto.tick();
  T.mine({ key: '0x' + 'f1'.repeat(32) });
  chainState.positions = [position({ sizeUsd: 500n * e30 })];

  // GMX's indexer stalls just before the copy executes; the chain goes on (no decrease of the position since).
  squid.height = node.head - 10;
  node.head += 200;
  await auto.tick();
  assert.equal((await T.intent(open.id)).status, 'done');
  const [stop] = (await T.intents('stop')).filter(s => s.close_of === open.id);
  assert.equal(stop.status, 'sent', `the copy's stop-loss is placed without waiting on the indexer (${stop.error})`);
  assert.ok(signer.signed.some(r => r.kind === 'stop'), 'a stop-loss was signed');
});

test('GX2-4b: a stop-loss that can\'t be sized yet is never given up while its grant is on, and holds up new opens', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async () => {
  const { auto, db, signer, node, squid, chainState, position, e30 } = T;
  const acct = await T.freshDb();
  await T.activeGrant(acct);
  await require('../src/gmx/copy').follow(acct, { leader: T.L, collateral_usdc: 100, max_leverage: 5, stop_loss_pct: 5, automatic: true });
  await T.signal('open');
  const [open] = (await auto.queueRecent([T.L])).filter(r => r.kind === 'open');
  await auto.tick();
  T.mine({ key: '0x' + 'f2'.repeat(32) });
  chainState.positions = [position({ sizeUsd: 500n * e30 })];

  // The indexer behind since before the copy executed, by more than the chain's logs are read for alone.
  squid.height = node.head - 10;
  node.head += 20000;
  await auto.tick();
  const [stop] = (await T.intents('stop')).filter(s => s.close_of === open.id);
  assert.equal(stop.status, 'queued');
  assert.match(stop.error, /indexer hasn't caught up/);

  // Half an hour on, still behind: the stop-loss keeps trying.
  await db.query(`UPDATE gmx_auto_intents SET created_at = now() - interval '31 minutes' WHERE id = $1`, [stop.id]);
  await T.ready();
  await auto.tick();
  const after = await T.intent(stop.id);
  assert.equal(after.status, 'queued', `a live copy's stop-loss is never given up (${after.error})`);

  // Meanwhile the trader opens again: no new copy is opened while the earlier one has no stop-loss.
  const before = signer.signed.length;
  await T.signal('open', { collateral: T.C.ADDRESSES.usdc });
  const [open2] = (await auto.queueRecent([T.L])).filter(r => r.kind === 'open');
  await T.ready();
  await auto.tick();
  assert.equal(signer.signed.slice(before).filter(r => r.kind === 'open').length, 0, 'no new open sent');
  assert.match((await T.intent(open2.id)).error, /earlier copy's stop-loss couldn't be placed yet/);

  // The indexer catches up: the stop-loss is placed.
  squid.height = node.head;
  await T.ready();
  await auto.tick();
  assert.equal((await T.intent(stop.id)).status, 'sent');
});
