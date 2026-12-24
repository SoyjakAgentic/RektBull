/**
 * New Graduations against a real Postgres, with the live feed and the checks as stand-ins: nothing read while nobody
 * switched it on; a coin told only if every check passed, and only if it was seen within 30 minutes of graduating;
 * a check that couldn't run fails it; once per account, within the day's limit and the hour's checks; never to an
 * account that didn't switch it on, or switched it off mid-pass; a Virtuals graduation's new token; Solana only from
 * pump.fun's stream; an alert that couldn't be raised or queued, done on the next pass; its links in the inbox and the
 * message. Also the checks themselves: each names its source, and a pass means each ran in full and found nothing.
 * Runs only when TEST_DATABASE_URL is set.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const DB = process.env.TEST_DATABASE_URL;
const T = n => '0x' + n.toString(16).padStart(40, '0');

test('New Graduations: checked graduations, told once, to the accounts that switched it on', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  Object.assign(process.env, { DATABASE_URL: DB, JWT_SECRET: 'test-secret', PUBLIC_URL: 'https://rektbull.test' });
  for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());

  // The live feed: what each chain's "Just graduated" column holds.
  const minutesAgo = m => new Date(Date.now() - m * 60000).toISOString();
  const feed = { base: [], bsc: [], solana: [] };
  let feedReads = 0;
  let streamed = true; // pump.fun's stream running (Solana's graduations are read only from it)
  require('../src/services/liveLaunches').live = async ({ chain }) => { feedReads++; return { ...(chain === 'solana' ? { streamed } : {}), columns: { graduated: { items: feed[chain] } } }; };
  // The checks: what each coin's would find.
  const verdicts = {};
  const checked = [];
  const ng = require('../src/services/newGraduations');
  ng.checkCoin = async (chain, token) => {
    checked.push(token);
    const v = verdicts[token] || 'pass';
    if (v === 'throw') throw new Error('the explorer timed out');
    return v === 'pass'
      ? { passed: true, checks: [{ check: 'token_risk', ok: true, detail: 'verdict low, no critical or high risk', source: 'RektBull\'s token check' }], reason: null }
      : { passed: false, checks: [], reason: v };
  };

  const ma = require('../src/services/myAgents');
  const acct = async w => (await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id', [w])).rows[0].id;
  const a = await acct(`0x${'ab'.repeat(20)}`);
  const b = await acct(`0x${'cd'.repeat(20)}`);
  const off = await acct(`0x${'ef'.repeat(20)}`); // never switches it on
  const alerts = async () => (await db.query('SELECT account_id::int AS account, kind, title, dedupe_key, detail FROM monitor_alerts ORDER BY id')).rows;

  // Off by default: nobody switched it on, so nothing is read or checked.
  const catalogEntry = ma.catalog().find(x => x.id === 'new_graduations');
  assert.equal(catalogEntry.default_on, false, 'opt-in');
  const GOOD = T(0xa1), RUG = T(0xa2), LATE = T(0xa3), BROKE = T(0xa4);
  feed.base = [{ token: GOOD, launchpad: 'virtuals', symbol: 'GOOD', at: minutesAgo(2) }];
  assert.deepEqual(await ng.tick(), { accounts: 0 });
  assert.equal(feedReads, 0, 'the feed isn\'t read while nobody is on');

  // Switched on (one tap: enabled true), a passing coin is told to each account on, once, with its checks and sources.
  await ma.update(a, 'new_graduations', { enabled: true });
  await ma.update(b, 'new_graduations', { enabled: true });
  feed.bsc = [
    { token: RUG.toUpperCase().replace('0X', '0x'), launchpad: 'fourmeme', symbol: 'RUG', at: minutesAgo(1) },
    { token: LATE, launchpad: 'fourmeme', symbol: 'LATE', at: minutesAgo(45) }, // seen too late to be news
  ];
  feed.solana = [{ token: 'So1anaMint1111111111111111111111111111111111', launchpad: 'pumpfun', symbol: 'SOLY', at: minutesAgo(3) }];
  verdicts[RUG] = 'The bundle check found a risk: a launch bundle holds 40%.';
  let r = await ng.tick();
  assert.deepEqual([r.accounts, r.checked], [2, 3], 'three fresh coins checked; the late one not even stored');
  assert.ok(!checked.includes(LATE));
  let got = await alerts();
  const good = got.filter(x => x.dedupe_key === `newgrad:base:${GOOD}`);
  assert.deepEqual(good.map(x => x.account).sort(), [Number(a), Number(b)].sort(), 'told to both accounts on');
  assert.ok(!got.some(x => x.account === Number(off)), 'never to an account that didn\'t switch it on');
  assert.ok(!got.some(x => x.dedupe_key.includes(RUG)), 'a coin that failed a check isn\'t told');
  assert.match(good[0].title, /^GOOD on Base graduated from Virtuals to Uniswap, and passed RektBull's checks$/);
  assert.deepEqual(good[0].detail.reasons[0], { text: 'verdict low, no critical or high risk', source: 'RektBull\'s token check' });
  assert.match(good[0].detail.reasons.at(-1).text, /Most new coins fall soon after they graduate/);
  assert.deepEqual([good[0].detail.link, good[0].detail.buy], [`/token?chain=base&token=${GOOD}`, `/trade?chain=base&token=${GOOD}&side=buy#trade-card`]);
  const sol = got.find(x => x.dedupe_key.startsWith('newgrad:solana:'));
  assert.equal(sol.detail.link, '/safety?chain=solana&token=So1anaMint1111111111111111111111111111111111#check-card', 'a Solana coin links its token check');
  const { rows: [rug] } = await db.query(`SELECT passed, reason FROM graduation_feed WHERE token = $1`, [RUG]);
  assert.deepEqual([rug.passed, rug.reason], [false, verdicts[RUG]], 'the reason kept; EVM tokens stored lowercase');
  // In the inbox: the coin and the buy, not the approval cleanup.
  const inbox = await require('../src/services/monitor').alerts(a);
  assert.deepEqual(inbox.find(x => x.title === good[0].title).links,
    [{ label: 'See the coin', path: `/token?chain=base&token=${GOOD}` }, { label: 'Review a buy', path: `/trade?chain=base&token=${GOOD}&side=buy#trade-card` }]);

  // The next pass: nothing checked or told twice.
  const before = got.length;
  r = await ng.tick();
  assert.deepEqual([r.checked, r.alerts, (await alerts()).length], [0, 0, before]);

  // A check that couldn't run fails the coin: nothing told on a guess.
  verdicts[BROKE] = 'throw';
  feed.base = [{ token: BROKE, launchpad: 'virtuals', symbol: 'BROKE', at: minutesAgo(1) }];
  await ng.tick();
  const { rows: [broke] } = await db.query(`SELECT passed, reason FROM graduation_feed WHERE token = $1`, [BROKE]);
  assert.deepEqual([broke.passed, broke.reason], [false, 'The checks couldn\'t run (the explorer timed out).']);
  assert.ok(!(await alerts()).some(x => x.dedupe_key.includes(BROKE)));

  // At most MAX_PER_DAY alerts to an account in any 24 hours: b already has 2 (GOOD, SOLY); with the limit at 3, one
  // more coin is told to b, the next isn't.
  ng.MAX_PER_DAY = 3;
  const C1 = T(0xb1), C2 = T(0xb2);
  feed.base = [{ token: C1, launchpad: 'virtuals', symbol: 'C1', at: minutesAgo(1) }];
  await ng.tick();
  feed.base = [{ token: C2, launchpad: 'virtuals', symbol: 'C2', at: minutesAgo(1) }];
  await ng.tick();
  got = await alerts();
  assert.deepEqual(got.filter(x => x.account === Number(b)).map(x => x.dedupe_key.split(':')[2]).filter(k => [C1, C2].includes(k)), [C1], 'the day\'s limit holds');
  ng.MAX_PER_DAY = 10;

  // At most MAX_CHECKS_PER_HOUR checks an hour (free data plans): over it, a coin waits, and is checked while fresh.
  ng.MAX_CHECKS_PER_HOUR = (await db.query(`SELECT count(*)::int AS n FROM graduation_feed WHERE checked_at > now() - interval '1 hour'`)).rows[0].n;
  const W = T(0xc1);
  feed.base = [{ token: W, launchpad: 'virtuals', symbol: 'WAIT', at: minutesAgo(1) }];
  assert.equal((await ng.tick()).checked, 0, 'the hour\'s checks used: it waits');
  ng.MAX_CHECKS_PER_HOUR = 60;
  assert.equal((await ng.tick()).checked, 1, 'checked once there\'s room');
  // A check cut off halfway (the worker stopped after it started reading) counts in the hour's allowance, and its coin
  // is checked again on a later pass while it's fresh (#236 review). A check that never returns stands in for the stop.
  const CUT = T(0xc2);
  feed.base = [{ token: CUT, launchpad: 'virtuals', symbol: 'CUT', at: minutesAgo(1) }];
  const checkBefore = ng.checkCoin;
  let started;
  const reached = new Promise(r => { started = r; });
  ng.checkCoin = async () => { started(); return new Promise(() => {}); };
  await ng.collect();
  ng.runChecks(); // never finishes, as a worker that stopped mid-check
  await reached;
  ng.checkCoin = checkBefore;
  assert.equal((await db.query('SELECT checked_at FROM graduation_feed WHERE chain = $1 AND token = $2', ['base', CUT])).rows[0].checked_at, null);
  ng.MAX_CHECKS_PER_HOUR = (await db.query(`SELECT count(*)::int AS n FROM graduation_feed WHERE checked_at > now() - interval '1 hour'`)).rows[0].n + 1;
  assert.equal((await ng.tick()).checked, 0, 'a check that never finished still counts');
  ng.MAX_CHECKS_PER_HOUR = 60;
  assert.equal((await ng.tick()).checked, 1, 'and its coin is checked again while it\'s fresh');
  feed.base = [];

  // Switched off: no longer told.
  await ma.update(b, 'new_graduations', { enabled: false });
  const D = T(0xd1);
  feed.base = [{ token: D, launchpad: 'virtuals', symbol: 'D', at: minutesAgo(1) }];
  await ng.tick();
  got = await alerts();
  assert.ok(got.some(x => x.account === Number(a) && x.dedupe_key === `newgrad:base:${D}`));
  assert.ok(!got.some(x => x.account === Number(b) && x.dedupe_key === `newgrad:base:${D}`), 'switched off: not told');

  // A Virtuals graduation replaces the curve's token: the new token is the one checked and linked.
  const CURVE = T(0xe1), NEWT = T(0xe2);
  feed.base = [{ token: CURVE, agent_token: NEWT, launchpad: 'virtuals', symbol: 'AGENT', at: minutesAgo(1) }];
  await ng.tick();
  assert.ok(checked.includes(NEWT) && !checked.includes(CURVE), 'the new token checked');
  assert.ok((await alerts()).some(x => x.account === Number(a) && x.dedupe_key === `newgrad:base:${NEWT}` && x.detail.buy.includes(NEWT)));

  // Without pump.fun's stream, Solana isn't read: a pool's creation time isn't when a coin graduated.
  streamed = false;
  feed.solana = [{ token: 'So1anaMint2222222222222222222222222222222222', launchpad: 'pumpfun', symbol: 'OLD', at: minutesAgo(1) }];
  feed.base = [];
  assert.deepEqual((await ng.tick()).not_read, ['solana: pump.fun\'s stream isn\'t running, and only it says when a curve completed']);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM graduation_feed WHERE token = 'So1anaMint2222222222222222222222222222222222'`)).rows[0].n, 0);
  streamed = true;
  feed.solana = [];

  // Switched off while a pass is under way (here, during the checks): not told; the setting is read when alerts are made.
  const c = await acct(`0x${'aa'.repeat(20)}`);
  await ma.update(c, 'new_graduations', { enabled: true });
  const MID = T(0xe3);
  feed.base = [{ token: MID, launchpad: 'virtuals', symbol: 'MID', at: minutesAgo(1) }];
  const realCheck = ng.checkCoin;
  ng.checkCoin = async (...args) => { await ma.update(c, 'new_graduations', { enabled: false }); return realCheck(...args); };
  await ng.tick();
  ng.checkCoin = realCheck;
  got = await alerts();
  assert.ok(got.some(x => x.account === Number(a) && x.dedupe_key === `newgrad:base:${MID}`));
  assert.ok(!got.some(x => x.account === Number(c)), 'switched off mid-pass: not told');

  // (The day's limit is tested above. From here c, switched on again, is also told the earlier coins still fresh.)
  ng.MAX_PER_DAY = 100;

  // Switched off after the pass read who has it on, just before the alert is saved: not told (it's checked as it's saved).
  await ma.update(c, 'new_graduations', { enabled: true });
  const LATER = T(0xe6);
  feed.base = [{ token: LATER, launchpad: 'virtuals', symbol: 'LATER', at: minutesAgo(1) }];
  const raiseBefore = ma.raise;
  ma.raise = async (id, list, opts) => {
    if (Number(id) === Number(c) && list[0].dedupe.endsWith(LATER)) await ma.update(c, 'new_graduations', { enabled: false });
    return raiseBefore(id, list, opts);
  };
  await ng.tick();
  ma.raise = raiseBefore;
  got = await alerts();
  assert.ok(got.some(x => x.account === Number(a) && x.dedupe_key === `newgrad:base:${LATER}`));
  assert.ok(!got.some(x => x.account === Number(c) && x.dedupe_key.endsWith(LATER)), 'switched off just before it was saved: not told');

  // A switch-off sent while an alert is being saved waits for it: the setting is held until the alert is saved.
  await ma.update(c, 'new_graduations', { enabled: true });
  const HELD = T(0xe7);
  const holdingDb = require('../src/config/db');
  let switched, forC = false, waited = null;
  const realTx = holdingDb.tx;
  const raiseHeld = ma.raise;
  ma.raise = async (id, list, opts) => { forC = Number(id) === Number(c) && list[0].dedupe.endsWith(HELD); try { return await raiseHeld(id, list, opts); } finally { forC = false; } };
  holdingDb.tx = fn => realTx(async client => {
    const out = await fn(client);
    if (!forC || switched) return out;
    let done = false;
    switched = ma.update(c, 'new_graduations', { enabled: false }).then(() => { done = true; }); // another connection
    await new Promise(r => setTimeout(r, 300));
    waited = !done; // still waiting for this transaction to end
    return out;
  });
  feed.base = [{ token: HELD, launchpad: 'virtuals', symbol: 'HELD', at: minutesAgo(1) }];
  await ng.tick();
  holdingDb.tx = realTx;
  ma.raise = raiseHeld;
  await switched;
  assert.equal(waited, true, 'the switch-off waited for the alert to be saved');
  assert.ok((await alerts()).some(x => x.account === Number(c) && x.dedupe_key === `newgrad:base:${HELD}`), 'saved while it was on');
  assert.equal((await db.query(`SELECT enabled FROM agent_settings WHERE account_id = $1 AND agent = 'new_graduations'`, [c])).rows[0].enabled, false, 'and the switch-off then went through');

  // An alert that couldn't be raised for one account is raised on the next pass, while the coin is fresh.
  await ma.update(c, 'new_graduations', { enabled: true });
  const RETRY = T(0xe4);
  feed.base = [{ token: RETRY, launchpad: 'virtuals', symbol: 'RETRY', at: minutesAgo(1) }];
  const realRaise = ma.raise;
  ma.raise = async (id, list) => { if (Number(id) === Number(c)) throw new Error('the database blinked'); return realRaise(id, list); };
  await ng.tick();
  ma.raise = realRaise;
  assert.ok(!(await alerts()).some(x => x.account === Number(c) && x.dedupe_key === `newgrad:base:${RETRY}`));
  await ng.tick();
  assert.ok((await alerts()).some(x => x.account === Number(c) && x.dedupe_key === `newgrad:base:${RETRY}`), 'told on the next pass');

  // Its sending couldn't be queued: nothing saved (the alert and its queueing are one transaction), so the next pass
  // raises and queues it.
  await db.query(`INSERT INTO alert_channels (account_id, kind, target, verified_at) VALUES ($1, 'telegram', '77', now())`, [c]);
  const dispatch = require('../src/alerts/dispatch');
  const realEnqueue = dispatch.enqueue;
  dispatch.enqueue = async () => { throw new Error('the queue blinked'); };
  const QUEUE = T(0xe5);
  feed.base = [{ token: QUEUE, launchpad: 'virtuals', symbol: 'QUEUE', at: minutesAgo(1) }];
  await ng.tick();
  dispatch.enqueue = realEnqueue;
  const queued = () => db.query(`SELECT count(*)::int AS n FROM alert_deliveries d JOIN monitor_alerts m ON m.id = d.alert_id WHERE m.account_id = $1 AND m.dedupe_key = $2`, [c, `newgrad:base:${QUEUE}`]).then(x => x.rows[0].n);
  assert.equal(await queued(), 0, 'nothing queued');
  assert.ok(!(await alerts()).some(x => x.account === Number(c) && x.dedupe_key === `newgrad:base:${QUEUE}`), 'and nothing saved');
  await ng.tick();
  assert.equal(await queued(), 1, 'raised and queued on the next pass');
  ng.MAX_PER_DAY = 10;
  // No alert saved since the channel was linked is left unqueued (so nothing needs a time-limited requeue).
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM monitor_alerts m JOIN alert_channels ch ON ch.account_id = m.account_id
    WHERE m.kind = 'new_graduations' AND m.created_at >= ch.verified_at AND NOT EXISTS (SELECT 1 FROM alert_deliveries d WHERE d.alert_id = m.id)`)).rows[0].n, 0);
  feed.base = [];

  // A feed that can't be read is named, and the rest still runs.
  require('../src/services/liveLaunches').live = async ({ chain }) => { if (chain === 'bsc') throw new Error('the RPC refused'); return { streamed: true, columns: { graduated: { items: [] } } }; };
  assert.deepEqual((await ng.tick()).not_read, ['bsc: the RPC refused']);

  // The alert as sent: plain (no severity in the subject), "See the coin".
  const { message } = require('../src/alerts/format');
  const m = message({ ...good[0], wallet: `0x${'ab'.repeat(20)}`, severity: 'medium' });
  assert.match(m.subject, /^RektBull: GOOD on Base graduated/);
  assert.equal(m.action, 'See the coin');
  assert.equal(m.url, `https://rektbull.test/token?chain=base&token=${GOOD}`);
  assert.match(m.text, new RegExp(`\\nReview a buy: https://rektbull\\.test/trade\\?chain=base&token=${GOOD}&side=buy#trade-card`), 'the buy in the message too');
  assert.deepEqual(m.more, [{ label: 'Review a buy', url: `https://rektbull.test/trade?chain=base&token=${GOOD}&side=buy#trade-card` }]);

  // A browser notification: the buy is a button of its own.
  const transports = require('../src/alerts/transports');
  const sent = [];
  const realPush = transports.push.send;
  transports.push.send = async (sub, payload) => { sent.push(payload); };
  await require('../src/alerts/dispatch').sendOne({ kind: 'push', target: JSON.stringify({ endpoint: 'https://push.example/1' }) }, { ...good[0], id: 9, wallet: `0x${'ab'.repeat(20)}`, severity: 'medium' });
  transports.push.send = realPush;
  assert.equal(sent[0].url, `https://rektbull.test/token?chain=base&token=${GOOD}`);
  assert.deepEqual(sent[0].actions, [{ action: 'link1', title: 'Review a buy', url: `https://rektbull.test/trade?chain=base&token=${GOOD}&side=buy#trade-card` }]);

  // One pass at a time (#236 review): while another worker's pass holds the lock, a pass skips, reading and checking nothing.
  require('../src/services/liveLaunches').live = async ({ chain }) => { feedReads++; return { ...(chain === 'solana' ? { streamed } : {}), columns: { graduated: { items: feed[chain] } } }; };
  const other = await db.getPool().connect();
  try {
    await other.query('SELECT pg_advisory_lock($1)', [ng.LOCK_ID]);
    const reads = feedReads;
    assert.deepEqual(await ng.tick(), { skipped: 'another pass is running' });
    assert.equal(feedReads, reads, 'nothing read');
    await other.query('SELECT pg_advisory_unlock($1)', [ng.LOCK_ID]);
  } finally { other.release(); }
  assert.equal((await ng.tick()).skipped, undefined, 'and runs once it\'s free');

  // RektBull's pause (the admin panel) holds at the moment each alert is saved (#236 review): an alert after the pause
  // is saved isn't, and one saved while a pause is being saved waits for it, then isn't either.
  const settingsMod = require('../src/admin/settings');
  const paused = { wallet: 'admin', action: 'agent_state', reason: 'test' };
  const PAUSED = T(0xf9);
  const pausedAlert = { kind: 'new_graduations', severity: 'medium', wallet: '', dedupe: `newgrad:base:${PAUSED}`, title: 'paused', detail: {} };
  await settingsMod.set('agent:new_graduations', { state: 'off' }, paused);
  assert.equal(await ma.raise(a, [pausedAlert], { whileOn: 'new_graduations' }), 0, 'paused: not saved');
  await settingsMod.set('agent:new_graduations', null, paused);
  // A pause on its way: its transaction holds the setting's lock; the alert waits for it, then sees it.
  const pausing = await db.getPool().connect();
  let raisedWhilePausing;
  try {
    await pausing.query('BEGIN');
    await pausing.query('SELECT pg_advisory_xact_lock(727050, hashtext($1))', ['agent:new_graduations']);
    await pausing.query(`INSERT INTO admin_settings (key, value, updated_by) VALUES ('agent:new_graduations', '{"state":"off"}', 'admin')`);
    let done = false;
    const raising = ma.raise(a, [pausedAlert], { whileOn: 'new_graduations' }).then(n => { done = true; return n; });
    await new Promise(r => setTimeout(r, 300));
    assert.equal(done, false, 'waits for the pause');
    await pausing.query('COMMIT');
    raisedWhilePausing = await raising;
  } finally { pausing.release(); }
  assert.equal(raisedWhilePausing, 0, 'then isn\'t saved');
  assert.ok(!(await alerts()).some(x => x.dedupe_key === pausedAlert.dedupe), 'nothing saved while paused');
  await settingsMod.set('agent:new_graduations', null, paused);
  assert.equal(await ma.raise(a, [pausedAlert], { whileOn: 'new_graduations' }), 1, 'back on: saved');
});

test('New Graduations\' checks: each names its source; a pass means every check ran and found nothing', async () => {
  for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];
  const dd = require('../src/services/dueDiligence');
  const ls = require('../src/services/launchSafety');
  const sl = require('../src/services/solanaLaunches');
  const ng = require('../src/services/newGraduations');
  const set = ({ risk, launch, mint }) => {
    dd.quickCheck = async () => { if (risk instanceof Error) throw risk; return risk; };
    ls.check = async () => { if (launch instanceof Error) throw launch; return launch; };
    sl.mintFlags = async ([t]) => ({ [t]: mint });
  };
  const okRisk = { verdict: 'low', flags: [{ severity: 'medium', title: 'a young pool' }], not_checked: [] };
  const okLaunch = { verdict: 'no_bundle_found', summary: 'No bundle found among the 20 largest buyers in the first hour.', flags: [{ severity: 'info', title: '3 early buyers were funded from a busy wallet, not counted' }] };

  set({ risk: okRisk, launch: okLaunch });
  let r = await ng.checkCoin('base', T(1));
  assert.equal(r.passed, true);
  assert.deepEqual(r.checks.map(c => [c.check, c.ok, c.source]), [['token_risk', true, 'RektBull\'s token check'], ['bundle', true, 'Launch Safety (bundles and insiders)']], 'no mint check off Solana');
  assert.equal(r.checks[1].detail, okLaunch.summary);

  set({ risk: okRisk, launch: okLaunch, mint: { flags: [{ level: 'ok', text: 'no mint authority' }] } });
  r = await ng.checkCoin('solana', 'Mint1');
  assert.deepEqual([r.passed, r.checks.at(-1).source], [true, 'Solana RPC (the mint)']);

  set({ risk: { verdict: 'high', flags: [{ severity: 'high', title: 'it can\'t be sold (a honeypot)' }], not_checked: [] }, launch: okLaunch });
  r = await ng.checkCoin('bsc', T(2));
  assert.deepEqual([r.passed, r.reason], [false, 'The token check found a high risk: it can\'t be sold (a honeypot).']);

  set({ risk: new Error('GoPlus is down'), launch: okLaunch });
  r = await ng.checkCoin('bsc', T(3));
  assert.deepEqual([r.passed, r.reason], [false, 'The token check couldn\'t run in full (GoPlus is down).']);

  // A part of the token check that couldn't run fails the coin, even with nothing found by the rest.
  set({ risk: { ...okRisk, not_checked: [{ check: 'goplus', reason: 'GoPlus timed out' }] }, launch: okLaunch });
  r = await ng.checkCoin('base', T(6));
  assert.deepEqual([r.passed, r.reason], [false, 'The token check couldn\'t run in full (goplus: GoPlus timed out).']);

  // A possible bundle (a medium finding) fails it too; the Trade desk would let it through.
  set({ risk: okRisk, launch: { verdict: 'possible_bundle', summary: 'Wallets with a shared funder bought 4% at launch.', flags: [{ severity: 'medium', title: 'Wallets with a shared funder bought 4% at launch' }] } });
  r = await ng.checkCoin('base', T(4));
  assert.deepEqual([r.passed, r.reason], [false, 'The bundle check found a possible risk: Wallets with a shared funder bought 4% at launch.']);

  set({ risk: okRisk, launch: { verdict: 'bundle_found', summary: 'x', flags: [{ severity: 'high', title: '2 early buyers are linked to the deployer' }] } });
  r = await ng.checkCoin('base', T(7));
  assert.deepEqual([r.passed, r.reason], [false, 'The bundle check found a risk: 2 early buyers are linked to the deployer.']);

  set({ risk: okRisk, launch: new Error('Too little of the launch could be read to say whether it was bundled') });
  r = await ng.checkCoin('base', T(5));
  assert.deepEqual([r.passed, r.reason], [false, 'The bundle check couldn\'t run (Too little of the launch could be read to say whether it was bundled).']);

  // A part of the bundle check that couldn't be read (a buyer's funding, the deployer) fails it too.
  set({ risk: okRisk, launch: { ...okLaunch, not_checked: [{ check: 'the funding of 0xab12…cd34', reason: 'the explorer didn\'t answer' }] } });
  r = await ng.checkCoin('base', T(8));
  assert.deepEqual([r.passed, r.reason], [false, 'The bundle check couldn\'t run in full (the funding of 0xab12…cd34: the explorer didn\'t answer).']);
  assert.deepEqual(r.checks.at(-1), { check: 'bundle', ok: false, detail: 'couldn\'t run in full: the funding of 0xab12…cd34: the explorer didn\'t answer', source: 'Launch Safety (bundles and insiders)' });
  set({ risk: okRisk, launch: { ...okLaunch, not_checked: [] } });
  assert.equal((await ng.checkCoin('base', T(9))).passed, true, 'an empty list: everything was read');

  set({ risk: okRisk, launch: okLaunch, mint: { flags: [{ level: 'bad', text: 'a freeze authority is set' }] } });
  r = await ng.checkCoin('solana', 'Mint2');
  assert.deepEqual([r.passed, r.reason], [false, 'Its mint has an authority: a freeze authority is set.']);

  set({ risk: okRisk, launch: okLaunch, mint: { not_checked: 'the mint couldn\'t be read' } });
  r = await ng.checkCoin('solana', 'Mint3');
  assert.deepEqual([r.passed, r.reason], [false, 'Its mint couldn\'t be read (the mint couldn\'t be read).']);
});
