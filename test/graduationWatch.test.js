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
  const fails = new Set(); // tokens whose read fails (an RPC error)
  const padOf = token => {
    reads.set(token, (reads.get(token) || 0) + 1);
    if (fails.has(token)) throw new Error('RPC down (stand-in)');
    const c = curves[token];
    if (!c) return null;
    return { launchpad: c.launchpad, name: c.launchpad === 'virtuals' ? 'Virtuals' : c.launchpad, ticker: c.launchpad === 'virtuals' ? 'VIRTY' : undefined, state: c.state, source: `${c.launchpad}'s contract (stand-in)`, ...(c.state === 'curve' ? { curve: { progress_pct: c.progress } } : {}), ...(c.agent ? { agent_token: c.agent } : {}) };
  };
  // identify() for a coin not known yet: like the real one, a failed call reads as "no launchpad".
  lp.identify = async (_chain, token) => { try { return padOf(token) || { launchpad: null }; } catch { return { launchpad: null }; } };
  // A coin known to be on a curve is read from that curve directly: a failed read throws.
  lp.virtualsV5Curve = async token => { const p = padOf(token); return p?.launchpad === 'virtuals' ? p : null; };
  lp.virtualsCurve = async () => null;
  lp.fourMemeCurve = async token => { const p = padOf(token); return p?.launchpad === 'fourmeme' ? p : null; };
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
  gw.CURVE_CACHE_S = 0; // every pass reads the stand-ins afresh
  // Graduation Watch is opt-in: each account here switches it on, as the agent's card or "Alert me at graduation" does.
  const acct = async (w, { on = true } = {}) => {
    const id = (await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id', [w])).rows[0].id;
    if (on) await ma.update(id, 'graduation_watch', { enabled: true });
    return id;
  };
  const z = await acct(`0x${'21'.repeat(20)}`, { on: false }); // holds VIRT, never switched it on: not watched
  const a = await acct(`0x${'ab'.repeat(20)}`); // holds VIRT and the pump.fun coin
  const b = await acct(`0x${'cd'.repeat(20)}`); // lists FOUR
  const c = await acct(`0x${'ef'.repeat(20)}`); // holds VIRT, switched it off
  await db.query(`INSERT INTO positions (account_id, chain, token, amount_raw, cost_usd) VALUES ($1, 'base', $2, 1000, 10), ($1, 'solana', $3, 1000, 10), ($4, 'base', $2, 5, 1),
    ($1, 'base', '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 1000000, 1), ($5, 'base', $2, 5, 1)`, [a, VIRT, PUMP_COIN, c, z]);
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
  // Ten at once on another account: all ten listed (each add is one statement; no connection held while it waits), the
  // eleventh refused at the limit.
  const many = Array.from({ length: 11 }, (_, i) => T(0xb000 + i));
  for (const t of many) curves[t] = { launchpad: 'virtuals', state: 'curve', progress: 5 };
  const f = await acct(`0x${'56'.repeat(20)}`);
  await Promise.all(many.slice(0, 10).map(t => gw.addCoin(f, 'base', t)));
  const fl = (await db.query(`SELECT settings FROM agent_settings WHERE account_id = $1 AND agent = 'graduation_watch'`, [f])).rows[0].settings.tokens;
  assert.deepEqual(fl.map(x => x.token).sort(), many.slice(0, 10).sort());
  await assert.rejects(gw.addCoin(f, 'base', many[10]), err => err.status === 409 && /up to 10 coins/.test(err.message));
  await db.query(`DELETE FROM agent_settings WHERE account_id = $1`, [f]);

  // A coin that graduates before the worker's first read: the add's own read is kept, so the graduation is seen and told.
  const { rows: [kept] } = await db.query(`SELECT state FROM graduation_coins WHERE chain = 'base' AND token = $1`, [V4]);
  assert.equal(kept.state, 'curve', 'the add\'s read is kept');
  curves[V4] = { launchpad: 'virtuals', state: 'graduated' };
  await gw.tick();
  assert.ok((await alerts()).some(x => x.account === Number(d) && x.dedupe_key === `meme:base:${V4}:graduated`), 'graduated before the first pass: told');

  // A new coin's first read failing: nothing is recorded, and it's read again on the next pass (not "not a curve coin").
  const FR = T(0xa50a);
  curves[FR] = { launchpad: 'virtuals', state: 'curve', progress: 30 };
  await db.query(`INSERT INTO positions (account_id, chain, token, amount_raw, cost_usd) VALUES ($1, 'base', $2, 7, 1)`, [d, FR]);
  fails.add(FR);
  await gw.tick();
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM graduation_coins WHERE token = $1`, [FR])).rows[0].n, 0, 'a failed first read records nothing');
  fails.delete(FR);
  await gw.tick();
  assert.equal((await db.query(`SELECT state FROM graduation_coins WHERE token = $1`, [FR])).rows[0].state, 'curve', 'read on the next pass');

  // A launchpad's own answer that a coin isn't its own: "not a curve coin", read again after a day, not given up for good.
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

  // A coin known to be on its curve whose read fails, or comes back as "no launchpad": it stays on its curve, and its
  // graduation, once read, is still told.
  const KC = T(0xa507);
  curves[KC] = { launchpad: 'virtuals', state: 'curve', progress: 40 };
  await gw.addCoin(d, 'base', KC);
  fails.add(KC);
  await gw.tick();
  fails.delete(KC);
  delete curves[KC]; // reads as no launchpad
  await gw.tick();
  assert.equal((await db.query(`SELECT state FROM graduation_coins WHERE token = $1`, [KC])).rows[0].state, 'curve', 'never downgraded to "not a curve coin"');
  curves[KC] = { launchpad: 'virtuals', state: 'graduated' };
  await gw.tick();
  assert.ok((await alerts()).some(x => x.account === Number(d) && x.dedupe_key === `meme:base:${KC}:graduated`), 'its graduation told');
  // Bought since: Meme Watch's graduation alert for it isn't a second one, but its sale is added to the one told.
  const kcAlert = async () => (await db.query(`SELECT id, kind, detail FROM monitor_alerts WHERE account_id = $1 AND dedupe_key = $2`, [d, `meme:base:${KC}:graduated`])).rows;
  const [kcBefore] = await kcAlert();
  assert.equal(kcBefore.detail.sell, undefined, 'a listed coin\'s alert has no sale');
  const kcSell = `/trade?chain=base&token=${KC}&side=sell&fraction=100#trade-card`;
  assert.equal(await ma.raise(d, [{ kind: 'meme_watch', severity: 'medium', wallet: '', title: 'KC on base: it graduated', detail: { sell: kcSell }, dedupe: `meme:base:${KC}:graduated` }]), 0, 'not raised again');
  assert.deepEqual((await kcAlert()).map(x => [x.id, x.kind, x.detail.sell]), [[kcBefore.id, 'graduation_watch', kcSell]], 'the same alert, now with the sale');
  assert.equal(require('../src/alerts/format').message({ ...kcBefore, detail: { ...kcBefore.detail, sell: kcSell }, wallet: '', severity: 'medium', title: 'x' }).action, 'Review the sell');
  // Any other repeat changes nothing.
  assert.equal(await ma.raise(d, [{ kind: 'meme_watch', severity: 'medium', wallet: '', title: 'KC on base: it graduated', detail: { sell: '/elsewhere' }, dedupe: `meme:base:${KC}:graduated` }]), 0);
  assert.equal((await kcAlert())[0].detail.sell, kcSell);

  // An add saving the coin on its curve while a pass is under way, then the pass reading it graduated: decided against the
  // row as stored, so its graduation is kept and told (the pass's own snapshot had no row).
  const RC = T(0xa508);
  await db.query(`INSERT INTO positions (account_id, chain, token, amount_raw, cost_usd) VALUES ($1, 'base', $2, 7, 1)`, [d, RC]);
  curves[RC] = { launchpad: 'virtuals', state: 'graduated' };
  const realV5 = lp.virtualsV5Curve;
  lp.virtualsV5Curve = async token => {
    if (token === RC) await gw.remember('base', RC, { launchpad: 'virtuals', progress_pct: 99, source: 'stand-in' });
    return realV5(token);
  };
  await gw.tick();
  lp.virtualsV5Curve = realV5;
  const { rows: [rc] } = await db.query(`SELECT state, graduated_at FROM graduation_coins WHERE token = $1`, [RC]);
  assert.deepEqual([rc.state, !!rc.graduated_at], ['graduated', true]);
  assert.ok((await alerts()).some(x => x.account === Number(d) && x.dedupe_key === `meme:base:${RC}:graduated`), 'told to its holder');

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

  // Only alerts a channel would take are tried again: 200 unsent alerts for a channel that wants only critical ones don't
  // keep e's from being queued.
  const g = await acct(`0x${'78'.repeat(20)}`);
  await db.query(`INSERT INTO alert_channels (account_id, kind, target, verified_at, min_severity) VALUES ($1, 'telegram', '43', now(), 'critical')`, [g]);
  await db.query(`INSERT INTO monitor_alerts (account_id, wallet, kind, severity, title, dedupe_key) SELECT $1, 'w', 'graduation_watch', 'medium', 't', 'filler:' || i FROM generate_series(1, 200) i`, [g]);

  // The same, when the coin graduates before the next pass (its 90% alert no longer due): still queued.
  const G2 = T(0xa509);
  curves[G2] = { launchpad: 'virtuals', state: 'curve', progress: 95 };
  await db.query(`INSERT INTO positions (account_id, chain, token, amount_raw, cost_usd) VALUES ($1, 'base', $2, 7, 1)`, [e, G2]);
  dispatch.enqueue = async () => { throw new Error('the database blinked'); };
  await gw.tick();
  dispatch.enqueue = realEnqueue;
  curves[G2] = { launchpad: 'virtuals', state: 'graduated' };
  await gw.tick();
  const g2 = (await db.query(`SELECT a.dedupe_key, count(d.id)::int AS n FROM monitor_alerts a LEFT JOIN alert_deliveries d ON d.alert_id = a.id WHERE a.account_id = $1 AND a.dedupe_key LIKE $2 GROUP BY a.dedupe_key ORDER BY 1`, [e, `%${G2}%`])).rows;
  assert.deepEqual(g2.map(x => [x.dedupe_key, x.n]), [[`grad:base:${G2}:about`, 1], [`meme:base:${G2}:graduated`, 1]], 'the 90% alert queued after all, and the graduation');

  assert.equal((await alerts()).filter(x => x.account === Number(z)).length, 0, 'a holder who never switched it on is told nothing');

  // A channel verified after an alert was raised isn't sent it by the retry (it had no channel then).
  const h = await acct(`0x${'9a'.repeat(20)}`);
  const H1 = T(0xa50b);
  curves[H1] = { launchpad: 'virtuals', state: 'curve', progress: 96 };
  await db.query(`INSERT INTO positions (account_id, chain, token, amount_raw, cost_usd) VALUES ($1, 'base', $2, 7, 1)`, [h, H1]);
  await gw.tick();
  await db.query(`INSERT INTO alert_channels (account_id, kind, target, verified_at) VALUES ($1, 'telegram', '44', now())`, [h]);
  await gw.tick();
  // Nor when the account had another channel then, which wanted only critical alerts (the retry picks the alert for that
  // one; the queue sends it only to channels from before it).
  const H2 = T(0xa511);
  const h2 = await acct(`0x${'9b'.repeat(20)}`);
  await db.query(`INSERT INTO alert_channels (account_id, kind, target, verified_at) VALUES ($1, 'telegram', '45', now())`, [h2]);
  curves[H2] = { launchpad: 'virtuals', state: 'curve', progress: 97 };
  await db.query(`INSERT INTO positions (account_id, chain, token, amount_raw, cost_usd) VALUES ($1, 'base', $2, 7, 1)`, [h2, H2]);
  dispatch.enqueue = async () => { throw new Error('the database blinked'); };
  await gw.tick();
  dispatch.enqueue = realEnqueue;
  await db.query(`INSERT INTO alert_channels (account_id, kind, target, verified_at) VALUES ($1, 'telegram', '46', now())`, [h2]);
  await gw.tick();
  const h2d = (await db.query(`SELECT c.target FROM alert_deliveries d JOIN alert_channels c ON c.id = d.channel_id JOIN monitor_alerts a ON a.id = d.alert_id WHERE a.account_id = $1`, [h2])).rows.map(r => r.target);
  assert.deepEqual(h2d, ['45'], 'queued to the channel it had, not the one linked since');
  const hd = (await db.query(`SELECT count(d.id)::int AS n FROM monitor_alerts a LEFT JOIN alert_deliveries d ON d.alert_id = a.id WHERE a.account_id = $1`, [h])).rows[0].n;
  assert.equal(hd, 0, 'an older alert isn\'t sent to a channel linked after it');
  // A channel linked again while active (Telegram re-linked, email confirmed again) keeps when it was first verified, so
  // the retry still sends it an alert from before; one switched off and on again counts as verified now.
  const channels = require('../src/alerts/channels');
  const H3 = T(0xa512);
  const h3 = await acct(`0x${'9c'.repeat(20)}`);
  const first = await channels.upsertVerified(h3, 'telegram', '47', null);
  const offOn = await channels.upsertVerified(h3, 'telegram', '48', null);
  await db.query(`UPDATE alert_channels SET verified_at = now() - interval '1 minute' WHERE id = ANY($1::bigint[])`, [[first.id, offOn.id]]);
  curves[H3] = { launchpad: 'virtuals', state: 'curve', progress: 97 };
  await db.query(`INSERT INTO positions (account_id, chain, token, amount_raw, cost_usd) VALUES ($1, 'base', $2, 7, 1)`, [h3, H3]);
  dispatch.enqueue = async () => { throw new Error('the database blinked'); };
  await gw.tick();
  dispatch.enqueue = realEnqueue;
  await db.query(`UPDATE alert_channels SET disabled_at = now() WHERE id = $1`, [offOn.id]);
  const relinked = await channels.upsertVerified(h3, 'telegram', '47', null);
  const back = await channels.upsertVerified(h3, 'telegram', '48', null);
  assert.equal(relinked.verified_at.getTime(), (await db.query('SELECT verified_at FROM alert_channels WHERE id = $1', [first.id])).rows[0].verified_at.getTime());
  assert.ok(Date.now() - back.verified_at.getTime() < 30000 && !back.disabled_at, 'switched on again: verified now');
  await gw.tick();
  const h3d = (await db.query(`SELECT c.target FROM alert_deliveries d JOIN alert_channels c ON c.id = d.channel_id JOIN monitor_alerts a ON a.id = d.alert_id WHERE a.account_id = $1 AND a.kind <> 'account_channels'`, [h3])).rows.map(r => r.target);
  // (Not counting the owner's "now receives your alerts" alerts for each new link, web audit 2, WA-1.)
  assert.deepEqual(h3d, ['47'], 'sent to the channel linked again, not to the one switched back on since');

  // Listed, not held: its graduation goes under Meme Watch's key too, so a later buy can't bring a second one.
  const LO = T(0xa50c);
  curves[LO] = { launchpad: 'virtuals', state: 'curve', progress: 50 };
  await gw.addCoin(h, 'base', LO);
  curves[LO] = { launchpad: 'virtuals', state: 'graduated' };
  await gw.tick(); await gw.tick();
  assert.ok((await alerts()).some(x => x.account === Number(h) && x.dedupe_key === `meme:base:${LO}:graduated`), 'one key for listed and held');

  // The worker storing a coin graduated (no time: it hadn't seen its curve) while an add was reading it on its curve: the
  // add gives it the time, so its graduation is told.
  const RG = T(0xa50d);
  curves[RG] = { launchpad: 'virtuals', state: 'curve', progress: 40 };
  const realV5b = lp.virtualsV5Curve;
  lp.virtualsV5Curve = async token => {
    const r = await realV5b(token);
    if (token === RG) await db.query(`INSERT INTO graduation_coins (chain, token, launchpad, state, checked_at) VALUES ('base', $1, 'virtuals', 'graduated', now())`, [RG]);
    return r;
  };
  await gw.addCoin(h, 'base', RG);
  lp.virtualsV5Curve = realV5b;
  curves[RG] = { launchpad: 'virtuals', state: 'graduated' };
  const { rows: [rg] } = await db.query(`SELECT state, graduated_at FROM graduation_coins WHERE token = $1`, [RG]);
  assert.deepEqual([rg.state, !!rg.graduated_at], ['graduated', true], 'given its graduation time');
  await gw.tick();
  assert.ok((await alerts()).some(x => x.account === Number(h) && x.dedupe_key === `meme:base:${RG}:graduated`), 'and told');

  // The agents page's edits write only what they set: a switch leaves the list as stored, and a list edit whose read
  // was overtaken (a coin added from the Live card while its new coin was being read) is refused, not saved over it.
  const LA = T(0xa50e), LN = T(0xa50f);
  curves[LA] = { launchpad: 'virtuals', state: 'curve', progress: 20 };
  curves[LN] = { launchpad: 'virtuals', state: 'curve', progress: 25 };
  const listed = (await ma.list(h)).agents.find(x => x.id === 'graduation_watch').tokens;
  const realCheck = gw.checkAddable;
  gw.checkAddable = async (chain, token) => { if (token === LN) await gw.addCoin(h, 'base', LA); return realCheck(chain, token); };
  await assert.rejects(ma.update(h, 'graduation_watch', { tokens: [...listed, { chain: 'base', token: LN }] }), err => err.status === 409 && /changed since it was loaded/.test(err.message));
  gw.checkAddable = realCheck;
  await ma.update(h, 'graduation_watch', { enabled: true });
  const keptNow = (await ma.list(h)).agents.find(x => x.id === 'graduation_watch').tokens.map(x => x.token);
  assert.ok(keptNow.includes(LA) && !keptNow.includes(LN), 'the coin added meanwhile kept, through the refused edit and a switch');
  // A page showing the list from before a coin was added (another tab, the Live card): its removal is refused.
  const shown = (await ma.list(h)).agents.find(x => x.id === 'graduation_watch').tokens;
  const LB = T(0xa510);
  curves[LB] = { launchpad: 'virtuals', state: 'curve', progress: 30 };
  await gw.addCoin(h, 'base', LB);
  await assert.rejects(ma.update(h, 'graduation_watch', { tokens: shown.slice(1), tokens_from: shown }), err => err.status === 409);
  const fresh = (await ma.list(h)).agents.find(x => x.id === 'graduation_watch').tokens;
  assert.ok(fresh.some(x => x.token === LB), 'the added coin kept');
  const after = await ma.update(h, 'graduation_watch', { tokens: fresh.filter(x => x.token !== LB), tokens_from: fresh });
  assert.ok(!after.tokens.some(x => x.token === LB), 'an edit from the list as stored is saved');
});
