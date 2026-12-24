/**
 * New Graduations against a real Postgres, with the live feed and the checks as stand-ins: nothing read while nobody
 * switched it on; a coin told only if every check passed, and only if it was seen within 30 minutes of graduating;
 * a check that couldn't run fails it; once per account, within the day's limit and the hour's checks; never to an
 * account that didn't switch it on. Also the checks themselves: each names its source, the first failing one is the
 * reason. Runs only when TEST_DATABASE_URL is set.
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
  require('../src/services/liveLaunches').live = async ({ chain }) => { feedReads++; return { columns: { graduated: { items: feed[chain] } } }; };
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
  const { rows: [rug] } = await db.query(`SELECT passed, reason, told_at FROM graduation_feed WHERE token = $1`, [RUG]);
  assert.deepEqual([rug.passed, rug.reason, rug.told_at], [false, verdicts[RUG], null], 'the reason kept; EVM tokens stored lowercase');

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

  // Switched off: no longer told.
  await ma.update(b, 'new_graduations', { enabled: false });
  const D = T(0xd1);
  feed.base = [{ token: D, launchpad: 'virtuals', symbol: 'D', at: minutesAgo(1) }];
  await ng.tick();
  got = await alerts();
  assert.ok(got.some(x => x.account === Number(a) && x.dedupe_key === `newgrad:base:${D}`));
  assert.ok(!got.some(x => x.account === Number(b) && x.dedupe_key === `newgrad:base:${D}`), 'switched off: not told');

  // A feed that can't be read is named, and the rest still runs.
  require('../src/services/liveLaunches').live = async ({ chain }) => { if (chain === 'bsc') throw new Error('the RPC refused'); return { columns: { graduated: { items: [] } } }; };
  assert.deepEqual((await ng.tick()).not_read, ['bsc: the RPC refused']);

  // The alert as sent: plain (no severity in the subject), "See the coin".
  const { message } = require('../src/alerts/format');
  const m = message({ ...good[0], wallet: `0x${'ab'.repeat(20)}`, severity: 'medium' });
  assert.match(m.subject, /^RektBull: GOOD on Base graduated/);
  assert.equal(m.action, 'See the coin');
  assert.equal(m.url, `https://rektbull.test/token?chain=base&token=${GOOD}`);
});

test('New Graduations\' checks: each names its source; the first that fails, or couldn\'t run, is the reason', async () => {
  for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];
  const dd = require('../src/services/dueDiligence');
  const launches = require('../src/services/launches');
  const sl = require('../src/services/solanaLaunches');
  const ng = require('../src/services/newGraduations');
  const set = ({ risk, launch, mint }) => {
    dd.quickCheck = async () => { if (risk instanceof Error) throw risk; return risk; };
    launches.forTrade = async () => { if (launch instanceof Error) throw launch; return launch; };
    sl.mintFlags = async ([t]) => ({ [t]: mint });
  };
  const okRisk = { verdict: 'low', flags: [{ severity: 'medium', title: 'a young pool' }] };
  const okLaunch = { risk: 'ok', detail: 'no launch bundle found' };

  set({ risk: okRisk, launch: okLaunch });
  let r = await ng.checkCoin('base', T(1));
  assert.equal(r.passed, true);
  assert.deepEqual(r.checks.map(c => [c.check, c.ok, c.source]), [['token_risk', true, 'RektBull\'s token check'], ['bundle', true, 'Launch Safety (bundles and insiders)']], 'no mint check off Solana');

  set({ risk: okRisk, launch: okLaunch, mint: { flags: [{ level: 'ok', text: 'no mint authority' }] } });
  r = await ng.checkCoin('solana', 'Mint1');
  assert.deepEqual([r.passed, r.checks.at(-1).source], [true, 'Solana RPC (the mint)']);

  set({ risk: { verdict: 'high', flags: [{ severity: 'high', title: 'it can\'t be sold (a honeypot)' }] }, launch: okLaunch });
  r = await ng.checkCoin('bsc', T(2));
  assert.deepEqual([r.passed, r.reason], [false, 'The token check found a high risk: it can\'t be sold (a honeypot).']);

  set({ risk: new Error('GoPlus is down'), launch: okLaunch });
  r = await ng.checkCoin('bsc', T(3));
  assert.deepEqual([r.passed, r.reason], [false, 'The token check couldn\'t run (GoPlus is down).']);

  set({ risk: okRisk, launch: { risk: 'confirm', detail: 'a group of 6 wallets', flags: [{ title: 'a launch bundle holds 22%' }] } });
  r = await ng.checkCoin('base', T(4));
  assert.deepEqual([r.passed, r.reason], [false, 'The bundle check found a risk: a launch bundle holds 22%.']);

  set({ risk: okRisk, launch: new Error('the explorer timed out') });
  r = await ng.checkCoin('base', T(5));
  assert.deepEqual([r.passed, r.reason], [false, 'The bundle check couldn\'t run (the bundle check couldn\'t run: the explorer timed out).']);

  set({ risk: okRisk, launch: okLaunch, mint: { flags: [{ level: 'bad', text: 'a freeze authority is set' }] } });
  r = await ng.checkCoin('solana', 'Mint2');
  assert.deepEqual([r.passed, r.reason], [false, 'Its mint has an authority: a freeze authority is set.']);

  set({ risk: okRisk, launch: okLaunch, mint: { not_checked: 'the mint couldn\'t be read' } });
  r = await ng.checkCoin('solana', 'Mint3');
  assert.deepEqual([r.passed, r.reason], [false, 'Its mint couldn\'t be read (the mint couldn\'t be read).']);
});
