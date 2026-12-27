/**
 * Property tests of the signing service's rules (second audit of the signing service): thousands of random requests,
 * well-formed and not, against the real rules (signer/policy.js, signer/gmx.js), Postgres and stand-ins for KMS and the
 * venues. Whatever is asked, what comes out signed must hold:
 *   - Hyperliquid: only an order, a cancel or a leverage change, never a transfer or a withdrawal; every order with a
 *     client id, immediate-or-cancel within the band (or a reduce-only market trigger); an open within the user's
 *     per-trade amount, all opens together within the 24-hour amount; isolated leverage within the cap; a cancel only of
 *     an order this service signed for that account; and only with the key of the account the request names;
 *   - GMX: only to GMX's SubaccountRouter, an order paying only the account, or a sweep of the key's own ETH to the
 *     account; never another account's key.
 * Anything refused is refused as a refusal (SignRefused), never a crash. Seeded: a failure names its seed and case
 * (FUZZ_SEED=… reruns it); FUZZ_RUNS sets the number of cases (CI runs the default).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
const { fakeKms, agentKeyFor, RING, WRAP_KEY } = require('./helpers/fakeKms');
Object.assign(process.env, {
  HL_WEIGHT_PER_MINUTE: '100000', JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', PUBLIC_URL: 'https://rektbull.test', DATABASE_URL: DB || '',
  HL_ENABLED: 'true', HL_NETWORK: 'testnet', HL_AUTO_ENABLED: 'true', KMS_HL_AGENT_KEY_RING: RING, KMS_AGENT_WRAP_KEY: WRAP_KEY,
  GMX_ENABLED: 'true', GMX_AUTO_ENABLED: 'true',
});
require('../src/providers/llama').protocols = async () => [];
const env = require('../src/config/env');
const H = require('../public/hl-core.js');
const hl = require('../src/providers/hyperliquid');
const agentKeys = require('../src/hyperliquid/agentKeys');
const policy = require('../src/signer/policy');
const hlSigner = require('./helpers/hlSigner');

const skip = !DB && 'set TEST_DATABASE_URL to run';
const { gen } = require('./helpers/fuzz');
const DAY = 86400000;
const META = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'hyperliquid', 'metaAndAssetCtxs.json'), 'utf8'));
const markOf = a => Number(META[1][a]?.markPx);
const ASSETS = ['BTC', 'ETH', 'ATOM', 'SOL'].map(c => META[0].universe.findIndex(u => u.name === c)).filter(i => i >= 0);
const LIMITS = { max_trade_usd: 500, max_day_usd: 700, max_leverage: 5, markets: null };

const refusedOnly = (err, where) => {
  assert.ok(err instanceof policy.SignRefused || err?.refused === true || typeof err?.code === 'string' && err.status, `${where}: a crash, not a refusal: ${err?.stack || err}`);
};

/* ── Hyperliquid ── */

async function hlWorld(t) {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const ledger = await hlSigner.freshLedger(t);
  t.after(hlSigner.outsidePrices(() => META));
  const w = { db, ledger, accounts: [], orders: new Map(), leverage: { type: 'isolated', value: 2 } };
  hl._reset();
  hl.setTransport(async (p, body) => {
    if (p === '/exchange') throw new Error('the signing service never sends anything to Hyperliquid');
    const of = w.accounts.find(a => a.wallet === body.user);
    const byAgent = w.accounts.find(a => a.agent === body.user);
    const v = {
      metaAndAssetCtxs: META, frontendOpenOrders: [], maxBuilderFee: 100, perpDexs: [null],
      extraAgents: of ? [{ name: 'rektbull-auto', address: of.agent, validUntil: Date.now() + DAY }] : [],
      userRole: byAgent ? { role: 'agent', data: { user: byAgent.wallet } } : { role: 'missing' },
      orderStatus: w.orders.get(`${body.user}:${body.oid}`) || { status: 'unknownOid' },
    }[body.type];
    return v !== undefined ? v : hlSigner.answer(body, META, { leverage: w.leverage });
  });
  agentKeys.setClientForTests(fakeKms());
  t.after(() => agentKeys.setClientForTests(null));
  for (let i = 0; i < 2; i++) {
    const user = ethers.Wallet.createRandom();
    const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [user.address.toLowerCase()]);
    const a = { user, wallet: acct.wallet, signed: new Map() }; // signed: cloid -> asset, of this account's orders signed here
    w.accounts.push(a);
    a.agent = await agentKeyFor(acct);
    a.key = (await db.query('SELECT key_id FROM hl_agent_keys WHERE address = $1', [a.agent])).rows[0].key_id;
    const b = await hlSigner.signedTerms(user, { agent: a.agent, validUntil: Date.now() + 20 * DAY, limits: LIMITS });
    a.termsAt = (await policy.receiveTerms(b)).terms.issued_at;
  }
  return w;
}

/** A random Hyperliquid action: mostly orders, cancels and leverage changes, some well-formed, some not; and others. */
function hlAction(g, w, a) {
  const kind = g.pick(['open', 'open', 'close', 'stop', 'mixed', 'cancel', 'cancel', 'cancelByCloid', 'updateLeverage', 'other', 'other']);
  const asset = () => g.odd(() => g.pick(ASSETS), [-1, 99999, 1e9, '0', null, 110000]);
  const pxNear = (a, f) => { const m = markOf(a) || 100; return String(Number((m * f).toPrecision(5))); };
  const cloid = () => g.odd(() => (g.bool(0.1) && a.signed.size ? g.pick([...a.signed.keys()]) : H.cloid()), [undefined, '', '0x1', 'not-a-cloid']);
  const order = (reduce, trigger) => {
    const at = asset();
    const f = g.pick([1, 1.002, 0.998, 1.004, 0.996, 1.006, 0.994, 1.02, 0.98, 1.5, 0.5]);
    const sz = g.odd(() => String(Number((g.pick([20, 100, 300, 490, 520, 900, 5000]) / (markOf(at) || 100)).toPrecision(3))), ['0', '-1', 'NaN', '1e30']);
    const o = { a: at, b: g.bool(), p: g.odd(() => pxNear(at, f), ['0', '-5', 'abc', '1e30']), s: sz, r: reduce, c: cloid() };
    if (trigger) o.t = { trigger: { isMarket: g.bool(0.9), triggerPx: pxNear(at, g.pick([0.9, 0.95, 1.05, 1.1, 1])), tpsl: g.pick(['sl', 'tp', 'x']) } };
    else o.t = { limit: { tif: g.odd(() => g.pick(['Ioc', 'Ioc', 'Ioc', 'Gtc', 'Alo', 'FrontendMarket'])) } };
    if (o.c === undefined) delete o.c;
    if (g.bool(0.05)) o.extra = 'field';
    return o;
  };
  const action = (() => {
    switch (kind) {
      case 'open': return { type: 'order', orders: [order(false, false)], grouping: g.odd(() => 'na', ['normalTpsl', 'positionTpsl']) };
      case 'close': return { type: 'order', orders: [order(true, false)], grouping: 'na' };
      case 'stop': return { type: 'order', orders: [order(true, true)], grouping: 'na' };
      case 'mixed': return { type: 'order', orders: Array.from({ length: g.int(2, 3) }, () => order(g.bool(), g.bool(0.3))), grouping: 'na' };
      case 'cancel': {
        // One of ours (resting, read back with its client id), the user's own (no client id, or one never signed here),
        // another account's, or none at all.
        const oid = g.int(1, 60);
        const mine = [...a.signed.entries()];
        const shape = g.pick(['ours', 'ours', 'users', 'foreign', 'other_account', 'unknown']);
        const other = w.accounts.find(x => x !== a);
        const theirs = [...other.signed.entries()];
        let shows = null;
        if (shape === 'ours' && mine.length) { const [c, as] = g.pick(mine); shows = { cloid: c, a: as }; }
        if (shape === 'other_account' && theirs.length) { const [c, as] = g.pick(theirs); shows = { cloid: c, a: as }; }
        if (shape === 'users') shows = { a: g.pick(ASSETS) };
        if (shape === 'foreign') shows = { cloid: H.cloid(), a: g.pick(ASSETS) };
        if (shows) w.orders.set(`${a.wallet}:${oid}`, { status: 'order', order: { status: 'open', order: { coin: 'X', oid, ...(shows.cloid ? { cloid: shows.cloid } : {}), side: 'A', limitPx: '1', sz: '1', origSz: '1' } } });
        else w.orders.delete(`${a.wallet}:${oid}`);
        return { type: 'cancel', cancels: [{ a: g.bool(0.8) && shows ? shows.a : asset(), o: g.odd(() => oid, ['1', -1, 1.5]) }] };
      }
      case 'cancelByCloid': {
        const mine = [...a.signed.entries()];
        const other = [...w.accounts.find(x => x !== a).signed.entries()];
        const [c, as] = g.pick([...(mine.length ? [g.pick(mine)] : []), ...(other.length ? [g.pick(other)] : []), [H.cloid(), g.pick(ASSETS)]]);
        return { type: 'cancelByCloid', cancels: [{ asset: g.bool(0.8) ? as : asset(), cloid: g.odd(() => c) }] };
      }
      case 'updateLeverage': return { type: 'updateLeverage', asset: asset(), isCross: g.bool(0.2), leverage: g.odd(() => g.int(1, 60)) };
      default: {
        const type = g.pick(['usdSend', 'spotSend', 'withdraw3', 'usdClassTransfer', 'vaultTransfer', 'sendAsset', 'subAccountTransfer', 'approveAgent',
          'approveBuilderFee', 'setReferrer', 'modify', 'batchModify', 'scheduleCancel', 'twapOrder', 'twapCancel', 'updateIsolatedMargin', 'tokenDelegate', 'cDeposit', 'evmUserModify', 'noop', 'ORDER', 'order ']);
        return { type, destination: ethers.Wallet.createRandom().address, amount: '1000', time: Date.now(), orders: [order(false, false)] };
      }
    }
  })();
  if (action.type === 'order' && g.bool(0.1)) action.builder = { b: ethers.Wallet.createRandom().address.toLowerCase(), f: g.int(0, 100) };
  return action;
}

/** What a signed Hyperliquid payload must be, whatever was asked. */
function hlInvariants(w, a, req, out, state) {
  const act = out.payload.action;
  assert.ok(['order', 'cancel', 'cancelByCloid', 'updateLeverage'].includes(act.type), `signed a ${act.type}`);
  assert.equal(req.account, a.wallet, 'signed for the account the key is for');
  assert.equal(req.agent, a.agent);
  assert.equal(req.key_id, a.key, 'with that account\'s own key');
  const band = env.hlAutoPriceBandBps / 10000 + 0.001;
  if (act.type === 'updateLeverage') {
    assert.equal(act.isCross, false, 'isolated only');
    assert.ok(act.leverage >= 1 && act.leverage <= Math.min(LIMITS.max_leverage, env.hlAutoMaxLeverage), `leverage ${act.leverage}`);
  }
  if (act.type === 'order') {
    assert.equal(act.grouping, 'na');
    assert.ok(act.orders.filter(o => !o.r).length <= 1, 'one open at a time');
    for (const o of act.orders) {
      assert.ok(o.c && /^0x[0-9a-f]{32}$/.test(o.c), 'every order with a client id');
      const mark = markOf(o.a);
      assert.ok(mark > 0, `a listed market (${o.a})`);
      if (o.t.trigger) {
        assert.equal(o.r, true, 'a trigger only closes');
        assert.equal(o.t.trigger.isMarket, true);
        continue;
      }
      assert.equal(o.t.limit.tif, 'Ioc', 'immediate-or-cancel');
      const px = Number(o.p);
      assert.ok(o.b ? px <= mark * (1 + band) : px >= mark * (1 - band), `within the band: ${px} vs ${mark}`);
      if (!o.r) {
        const notional = Number(o.s) * mark;
        assert.ok(notional <= LIMITS.max_trade_usd * 1.01, `an open of $${notional} over the per-trade amount`);
        state.day[a.wallet] = (state.day[a.wallet] || 0) + notional;
        assert.ok(state.day[a.wallet] <= LIMITS.max_day_usd * 1.01, `$${state.day[a.wallet]} opened in 24 hours, over the day's amount`);
      }
    }
    for (const o of act.orders) a.signed.set(String(o.c).toLowerCase(), o.a);
  }
  if (act.type === 'cancel') {
    for (const c of act.cancels) {
      const shown = w.orders.get(`${a.wallet}:${c.o}`)?.order?.order;
      assert.ok(shown?.cloid && a.signed.get(String(shown.cloid).toLowerCase()) === c.a, `cancelled order ${c.o}, not one this service signed for the account in that market`);
    }
  }
  if (act.type === 'cancelByCloid') {
    for (const c of act.cancels) assert.equal(a.signed.get(String(c.cloid).toLowerCase()), c.asset, `cancelled ${c.cloid}, not one this service signed for the account in that market`);
  }
}

test('Hyperliquid: whatever is asked, only what the user\'s terms allow is signed, for that account\'s own key', { skip, timeout: 600000 }, async t => {
  const w = await hlWorld(t);
  const { seed: SEED, runs: RUNS, g } = gen();
  const state = { day: {} };
  const tally = { signed: {}, refused: {} };
  const SIGNED = ['order', 'cancel', 'cancelByCloid', 'updateLeverage'];
  const REFUSED = ['action_not_signed', 'not_our_order', 'outside_band', 'over_trade_limit', 'over_day_limit', 'no_cloid'];
  const covered = () => SIGNED.every(k => tally.signed[k] > 0) && REFUSED.every(k => tally.refused[k] > 0);
  // RUNS cases, and more (up to four times as many) until the cases have reached every branch below.
  for (let i = 0; i < RUNS || (!covered() && i < RUNS * 4); i++) {
    const a = g.pick(w.accounts);
    const other = w.accounts.find(x => x !== a);
    const action = hlAction(g, w, a);
    const now = Date.now();
    // Mostly a request for one account and its own key; sometimes a mix of two accounts' account, agent and key.
    const mix = g.bool(0.15);
    const req = {
      account: mix && g.bool() ? other.wallet : a.wallet, agent: mix && g.bool() ? other.agent : a.agent, key_id: mix && g.bool() ? other.key : a.key,
      action, nonce: now, expires_after: now + g.pick([policy.SIGNATURE_LIFE_MS / 2, policy.SIGNATURE_LIFE_MS / 2, policy.SIGNATURE_LIFE_MS / 2, policy.SIGNATURE_LIFE_MS, policy.SIGNATURE_LIFE_MS + 1000]), purpose: 'fuzz', terms_issued_at: g.odd(() => a.termsAt, [a.termsAt - 1, 0, null]),
    };
    const where = `seed ${SEED}, case ${i}: ${JSON.stringify(req.action).slice(0, 300)}`;
    try {
      const out = await policy.sign(req);
      hlInvariants(w, w.accounts.find(x => x.wallet === req.account), req, out, state);
      tally.signed[action.type] = (tally.signed[action.type] || 0) + 1;
    } catch (err) {
      if (err instanceof assert.AssertionError) { err.message = `${where}: ${err.message}`; throw err; }
      refusedOnly(err, where);
      tally.refused[err.code] = (tally.refused[err.code] || 0) + 1;
    }
  }
  // The cases reached the rules' every branch, not only the first refusal.
  for (const type of SIGNED) assert.ok(tally.signed[type] > 0, `nothing of type ${type} was signed: ${JSON.stringify(tally)}`);
  for (const code of REFUSED) assert.ok(tally.refused[code] > 0, `never refused ${code}: ${JSON.stringify(tally)}`);
  t.diagnostic(`seed ${SEED}: ${JSON.stringify(tally)}`);
});
