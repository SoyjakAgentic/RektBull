/**
 * Graduation Watch against a real Postgres, with the launchpads as stand-ins:
 * a coin added to the list only while it's on a curve; held and listed coins
 * read once for everyone; an alert at 90% sold and one at graduation, each
 * once per account, none for an account that switched it off; a holder's
 * graduation the same alert as Meme Watch's (never two); a graduated coin not
 * read again. Runs only when TEST_DATABASE_URL is set.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const DB = process.env.TEST_DATABASE_URL;
const T = n => '0x' + n.toString(16).padStart(40, '0');

test('Graduation Watch: about to graduate, graduated, once each', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  Object.assign(process.env, { DATABASE_URL: DB, JWT_SECRET: 'test-secret', PUBLIC_URL: 'https://rektbull.test' });
  for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());

  const VIRT = T(0xa501), FOUR = T(0xf401), GRAD = T(0xf402), CLANK = T(0xc101), AGENT = T(0xa5a5);
  const PUMP_COIN = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
  const INITIAL = 793_100_000_000_000n;

  // The launchpads, as stand-ins: what each coin's curve reads as now, and how often it was read.
  const curves = {
    [VIRT]: { launchpad: 'virtuals', state: 'curve', progress: 50 },
    [FOUR]: { launchpad: 'fourmeme', state: 'curve', progress: 80 },
    [GRAD]: { launchpad: 'fourmeme', state: 'graduated' },
    [CLANK]: { launchpad: 'clanker', state: 'pool' },
  };
  const reads = new Map();
  const lp = require('../src/services/launchpads');
  lp.identify = async (_chain, token) => {
    reads.set(token, (reads.get(token) || 0) + 1);
    const c = curves[token];
    if (!c) return { launchpad: null };
    return { launchpad: c.launchpad, name: c.launchpad === 'virtuals' ? 'Virtuals' : c.launchpad, ticker: c.launchpad === 'virtuals' ? 'VIRTY' : undefined, state: c.state, source: `${c.launchpad}'s contract (stand-in)`, ...(c.state === 'curve' ? { curve: { progress_pct: c.progress } } : {}), ...(c.agent ? { agent_token: c.agent } : {}) };
  };
  let pump = { sold: 0.92, complete: false };
  const sl = require('../src/services/solanaLaunches');
  sl.pumpGlobal = async () => ({ initial_real_token_reserves: INITIAL.toString(), fee_bps: 95 });
  const rpc = require('../src/providers/rpc');
  rpc.solanaRpc = async (method, params) => {
    assert.equal(method, 'getMultipleAccounts');
    return { value: params[0].map(() => {
      const b = Buffer.alloc(81);
      b.writeBigUInt64LE(BigInt(Math.round(Number(INITIAL) * (1 - pump.sold))), 24);
      b.writeBigUInt64LE(50_000_000_000n, 32);
      b[48] = pump.complete ? 1 : 0;
      return { owner: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', data: [b.toString('base64'), 'base64'] };
    }) };
  };

  const ma = require('../src/services/myAgents');
  const gw = require('../src/services/graduationWatch');
  const acct = async w => (await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id', [w])).rows[0].id;
  const a = await acct(`0x${'ab'.repeat(20)}`); // holds VIRT and the pump.fun coin
  const b = await acct(`0x${'cd'.repeat(20)}`); // lists FOUR
  const c = await acct(`0x${'ef'.repeat(20)}`); // holds VIRT, switched it off
  await db.query(`INSERT INTO positions (account_id, chain, token, amount_raw, cost_usd) VALUES ($1, 'base', $2, 1000, 10), ($1, 'solana', $3, 1000, 10), ($4, 'base', $2, 5, 1),
    ($1, 'base', '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 1000000, 1)`, [a, VIRT, PUMP_COIN, c]);
  await ma.update(c, 'graduation_watch', { enabled: false });

  // The list: only coins on a curve now, only on Base, BNB Chain and Solana.
  await assert.rejects(ma.update(b, 'graduation_watch', { tokens: [{ chain: 'bsc', token: GRAD }] }), /already graduated/);
  await assert.rejects(ma.update(b, 'graduation_watch', { tokens: [{ chain: 'base', token: CLANK }] }), /isn't a coin on Virtuals' bonding curve/);
  await assert.rejects(ma.update(b, 'graduation_watch', { tokens: [{ chain: 'ethereum', token: FOUR }] }), /chain must be one of: base, bsc, solana/);
  const card = await ma.update(b, 'graduation_watch', { tokens: [{ chain: 'bsc', token: FOUR.toUpperCase().replace('0X', '0x') }] });
  assert.deepEqual([card.tokens.length, card.tokens[0].token, card.token_chains, card.status.state, card.schedule], [1, FOUR, ['base', 'bsc', 'solana'], 'on', 'Every 15 seconds']);
  assert.ok(card.tokens[0].added_at, 'kept when it was added');
  const again = await ma.update(b, 'graduation_watch', { tokens: [...card.tokens, { chain: 'bsc', token: FOUR }] });
  assert.equal(again.tokens[0].added_at, card.tokens[0].added_at, 'adding it again changes nothing');

  const alerts = async () => (await db.query('SELECT account_id::int AS account, kind, title, dedupe_key, detail FROM monitor_alerts ORDER BY id')).rows;

  // First pass: the pump.fun coin is 92% sold; the others aren't close.
  let r = await gw.tick();
  assert.deepEqual([r.coins, r.alerts], [3, 1], 'VIRT (held by two), the pump.fun coin and FOUR: each read once; USDC not watched');
  let got = await alerts();
  assert.equal(got[0].account, Number(a));
  assert.equal(got[0].title, `DezXAZ…B263 on Solana: 92% of its curve sold, close to graduating`);
  assert.equal(got[0].detail.sell, `/trade?chain=solana&token=${PUMP_COIN}&side=sell&fraction=100#trade-card`, 'a holder gets a sale ready');
  assert.match(got[0].detail.reasons[0].text, /92% of what pump\.fun's bonding curve sells is sold\. At 100% it graduates and trades on PumpSwap/);
  assert.match(got[0].detail.reasons[0].source, /pump\.fun bonding curve/);
  const fmt = require('../src/alerts/format');
  let m = fmt.message({ ...got[0], kind: 'graduation_watch', severity: 'medium', wallet: `0x${'ab'.repeat(20)}`, id: 1 });
  assert.deepEqual([m.subject, m.action, m.url], [`RektBull: ${got[0].title}`, 'Review the sell', `https://rektbull.test${got[0].detail.sell}`]);

  // The same again: nothing new.
  r = await gw.tick();
  assert.equal(r.alerts, 0);

  // FOUR reaches 95%; VIRT graduates (Meme Watch told A first: no second alert); the pump.fun coin graduates.
  curves[FOUR].progress = 95;
  curves[VIRT] = { launchpad: 'virtuals', state: 'graduated', agent: AGENT };
  pump = { sold: 1, complete: true };
  await ma.raise(a, [{ kind: 'meme_watch', severity: 'medium', wallet: `0x${'ab'.repeat(20)}`, title: 'VIRTY on base: it graduated from Virtuals\' bonding curve', detail: {}, dedupe: `meme:base:${VIRT}:graduated` }]);
  r = await gw.tick();
  got = (await alerts()).filter(x => x.kind === 'graduation_watch');
  assert.deepEqual(got.map(x => [x.account, x.dedupe_key]), [
    [Number(a), `grad:solana:${PUMP_COIN}:about`],
    [Number(a), `meme:solana:${PUMP_COIN}:graduated`],
    [Number(b), `grad:bsc:${FOUR}:about`],
  ], 'FOUR for B; the pump.fun coin\'s graduation for A; VIRT\'s already told by Meme Watch; nothing for C, who switched it off');
  const four = got[2];
  assert.equal(four.title, `0x0000…f401 on BNB Chain: 95% of its curve sold, close to graduating`);
  assert.deepEqual([four.detail.link, four.detail.buy, four.detail.sell], [`/token?chain=bsc&token=${FOUR}`, `/trade?chain=bsc&token=${FOUR}&side=buy#trade-card`, undefined], 'a listed coin links its page');
  m = fmt.message({ ...four, kind: 'graduation_watch', severity: 'medium', wallet: `0x${'cd'.repeat(20)}`, id: 2 });
  assert.equal(m.action, 'See the token');
  assert.match(got[1].title, /it graduated from pump\.fun's bonding curve/);
  assert.match(got[1].detail.reasons[0].text, /now trades on PumpSwap, the same token/);

  // Graduated: not read again.
  const before = reads.get(VIRT);
  await gw.tick();
  assert.equal(reads.get(VIRT), before, 'a graduated coin isn\'t read again');
  const { rows: [v] } = await db.query(`SELECT state, agent_token, graduated_at FROM graduation_coins WHERE chain = 'base' AND token = $1`, [VIRT]);
  assert.deepEqual([v.state, v.agent_token, !!v.graduated_at], ['graduated', AGENT, true]);

  // C switches it back on: it was graduated before, so C gets VIRT's graduation now (it was watching then too, by holding).
  await ma.update(c, 'graduation_watch', { enabled: true });
  await gw.tick();
  const cs = (await alerts()).filter(x => x.account === Number(c));
  assert.deepEqual(cs.map(x => x.dedupe_key), [`meme:base:${VIRT}:graduated`]);
  assert.equal(cs[0].detail.link, `/token?chain=base&token=${AGENT}`, 'a Virtuals graduate links the token it now trades as');
  assert.match(cs[0].detail.reasons[0].text, new RegExp(`now trades on Uniswap as ${AGENT}`));

  // CodeRabbit's review of #230. Two adds at once: both coins end up on the list (the list is read and written under a
  // lock per account).
  const V2 = T(0xa502), V3 = T(0xa503), V4 = T(0xa504), NC = T(0xa505);
  for (const t of [V2, V3, V4]) curves[t] = { launchpad: 'virtuals', state: 'curve', progress: 10 };
  const d = await acct(`0x${'12'.repeat(20)}`);
  await Promise.all([gw.addCoin(d, 'base', V2), gw.addCoin(d, 'base', V3)]);
  assert.deepEqual((await gw.addCoin(d, 'base', V4)).tokens.map(x => x.token).sort(), [V2, V3, V4].sort(), 'no add lost another');

  // A coin that graduates before the worker's first read: the add's own read is kept, so the graduation is seen and told.
  const { rows: [kept] } = await db.query(`SELECT state FROM graduation_coins WHERE chain = 'base' AND token = $1`, [V4]);
  assert.equal(kept.state, 'curve', 'the add\'s read is kept');
  curves[V4] = { launchpad: 'virtuals', state: 'graduated' };
  await gw.tick();
  assert.ok((await alerts()).some(x => x.account === Number(d) && x.dedupe_key === `grad:base:${V4}:graduated`), 'graduated before the first pass: told');

  // A lookup that failed reads as "not a curve coin": read again after a day, not given up for good.
  await db.query(`INSERT INTO positions (account_id, chain, token, amount_raw, cost_usd) VALUES ($1, 'base', $2, 7, 1)`, [d, NC]);
  await gw.tick();
  assert.equal((await db.query(`SELECT state FROM graduation_coins WHERE token = $1`, [NC])).rows[0].state, 'not_curve');
  curves[NC] = { launchpad: 'virtuals', state: 'curve', progress: 95 };
  const ncReads = reads.get(NC);
  await gw.tick();
  assert.equal(reads.get(NC), ncReads, 'not read again within the day');
  await db.query(`UPDATE graduation_coins SET checked_at = now() - interval '25 hours' WHERE token = $1`, [NC]);
  await gw.tick();
  assert.equal((await db.query(`SELECT state FROM graduation_coins WHERE token = $1`, [NC])).rows[0].state, 'curve', 'read again after a day');
  assert.ok((await alerts()).some(x => x.account === Number(d) && x.dedupe_key === `grad:base:${NC}:about`));

  // Held and listed: one graduation alert, whichever key it went under. Sold, still listed: not told again.
  const V5C = T(0xa506);
  curves[V5C] = { launchpad: 'virtuals', state: 'curve', progress: 20 };
  await db.query(`INSERT INTO positions (account_id, chain, token, amount_raw, cost_usd) VALUES ($1, 'base', $2, 7, 1)`, [d, V5C]);
  await gw.addCoin(d, 'base', V5C);
  await gw.tick();
  curves[V5C] = { launchpad: 'virtuals', state: 'graduated' };
  await gw.tick();
  await db.query(`DELETE FROM positions WHERE account_id = $1 AND token = $2`, [d, V5C]);
  await gw.tick();
  assert.deepEqual((await alerts()).filter(x => x.account === Number(d) && x.dedupe_key.endsWith(`${V5C}:graduated`)).map(x => x.dedupe_key), [`meme:base:${V5C}:graduated`], 'told once, as a holder');

  // An alert stored but not queued (the queue failed after the insert): queued on a later pass.
  const e = await acct(`0x${'34'.repeat(20)}`);
  await db.query(`INSERT INTO alert_channels (account_id, kind, target, verified_at) VALUES ($1, 'telegram', '42', now())`, [e]);
  await db.query(`INSERT INTO positions (account_id, chain, token, amount_raw, cost_usd) VALUES ($1, 'bsc', $2, 7, 1)`, [e, FOUR]);
  const dispatch = require('../src/alerts/dispatch');
  const realEnqueue = dispatch.enqueue;
  dispatch.enqueue = async () => { throw new Error('the database blinked'); };
  await gw.tick();
  dispatch.enqueue = realEnqueue;
  const deliveries = async () => (await db.query(`SELECT count(*)::int AS n FROM alert_deliveries d JOIN monitor_alerts a ON a.id = d.alert_id WHERE a.account_id = $1`, [e])).rows[0].n;
  assert.equal((await alerts()).filter(x => x.account === Number(e)).length, 1, 'the alert was stored');
  assert.equal(await deliveries(), 0, 'but not queued');
  await gw.tick();
  assert.equal(await deliveries(), 1, 'queued on the next pass');
});
