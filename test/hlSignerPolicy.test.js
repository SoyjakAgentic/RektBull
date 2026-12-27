/**
 * The signing service's rules (signer/policy.js), against Postgres (TEST_DATABASE_URL), a stand-in KMS and a stand-in
 * Hyperliquid. Every refusal here is the signing service's own, on its own reads: nothing the trade service says counts.
 *   - the terms: only the account's own wallet's, fresh, for an agent Hyperliquid shows that account approving; the
 *     latest kept, an older set refused;
 *   - with no terms, closes and cancels are still signed (stopping is never blocked); opens are not; a cancel only of an
 *     order this service signed (by its client id, or Hyperliquid's record of it naming one), never the user's own;
 *   - every order with a client id; an open: immediate-or-cancel, within the band, one at a time, its client id signed once, in the terms' markets,
 *     under the per-trade and 24-hour amounts, isolated at no more than the cap, and the market rules with the user's
 *     opt-ins;
 *   - triggers that would fire at once or aren't reduce-only, leverage over the cap, anything that isn't an order, cancel
 *     or leverage change, a signature that would live over a minute, an agent Hyperliquid doesn't show, a key disabled
 *     in KMS: refused;
 *   - the terms in force: only those the trade service holds too; ended terms stop opens, never closes, stops or cancels;
 *   - the book's share exactly, with no allowance on top.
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
});
require('../src/providers/llama').protocols = async () => [];
const H = require('../public/hl-core.js');
const hl = require('../src/providers/hyperliquid');
const agentKeys = require('../src/hyperliquid/agentKeys');
const policy = require('../src/signer/policy');
const hlSigner = require('./helpers/hlSigner');

const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'hyperliquid', `${name}.json`), 'utf8'));
const META = fixture('metaAndAssetCtxs');
const DAY = 86400000;
const LIMITS = { max_trade_usd: 500, max_day_usd: 800, max_leverage: 5, markets: null };
const asset = coin => META[0].universe.findIndex(u => u.name === coin);
const BTC = asset('BTC');
const ATOM = asset('ATOM');
const MARK = Number(META[1][BTC].markPx);

async function setup(t) {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const ledger = await hlSigner.freshLedger(t);
  await ledger.migrate();
  t.after(hlSigner.outsidePrices(() => META));
  const user = ethers.Wallet.createRandom();
  const wallet = user.address.toLowerCase();
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [wallet]);
  const s = { db, ledger, user, wallet, listed: true, leverage: { type: 'isolated', value: 2 }, orders: new Map() };
  hl._reset();
  hl.setTransport(async (p, body) => {
    if (p === '/exchange') throw new Error('the signing service never sends anything');
    const v = {
      metaAndAssetCtxs: META, frontendOpenOrders: [], maxBuilderFee: 100, perpDexs: [null],
      extraAgents: s.listed ? [{ name: 'rektbull-auto', address: s.agent, validUntil: Date.now() + DAY }] : [],
      userRole: body.user === s.agent ? { role: 'agent', data: { user: wallet } } : { role: 'missing' },
      orderStatus: s.orders.get(body.oid) || { status: 'unknownOid' },
    }[body.type];
    if (body.type === 'activeAssetData' && s.during) { // something happening while an open is being checked
      const during = s.during;
      s.during = null;
      await during();
    }
    return v !== undefined ? v : hlSigner.answer(body, META, { leverage: s.leverage, bookUsd: s.bookUsd });
  });
  s.kms = fakeKms();
  agentKeys.setClientForTests(s.kms);
  t.after(() => agentKeys.setClientForTests(null));
  s.agent = await agentKeyFor(acct);
  s.key = (await db.query('SELECT key_id, key_version, storage, account_id FROM hl_agent_keys WHERE address = $1', [s.agent])).rows[0];
  assert.equal(s.key.storage, 'envelope', 'kept sealed by the signing service by default');
  return s;
}

/** Terms the user's wallet signs, sent as the API sends them. */
async function sendTerms(s, o = {}) {
  const b = await hlSigner.signedTerms(o.signer || s.user, { agent: s.agent, validUntil: Date.now() + 20 * DAY, limits: { ...LIMITS, ...o.limits }, optIns: o.optIns, issuedAt: o.issuedAt });
  if (o.signer) b.terms.account = s.user.address; // signed by another wallet, in this account's name
  const r = await policy.receiveTerms(b);
  s.termsAt = Math.max(s.termsAt || 0, r.terms.issued_at); // the terms the trade service holds: the latest sent
  return r;
}

const open = (o = {}) => H.orderWire({ asset: o.asset ?? BTC, isBuy: o.isBuy ?? true, px: String(o.px ?? Math.round(MARK * 1.003)), sz: o.sz ?? '0.004', tif: o.tif ?? 'Ioc', cloid: 'cloid' in o ? o.cloid : H.cloid() });
const close = (o = {}) => H.orderWire({ asset: BTC, isBuy: false, px: String(Math.round(MARK * 0.997)), sz: '0.004', reduceOnly: true, tif: 'Ioc', cloid: H.cloid(), ...o });
const stopAt = (o = {}) => H.orderWire({ asset: BTC, isBuy: false, px: String(Math.round(MARK * 0.9)), sz: '0.004', reduceOnly: true, trigger: { triggerPx: String(Math.round(MARK * 0.95)), isMarket: true, tpsl: 'sl' }, cloid: H.cloid(), ...o });
/** Hyperliquid shows `oid` resting on the account, with client id `cloid` (none: the user's own order, placed without). */
const rests = (s, oid, cloid) => s.orders.set(oid, { status: 'order', order: { order: { coin: 'BTC', oid, ...(cloid ? { cloid } : {}), side: 'A', limitPx: String(MARK * 0.9), sz: '0.004', origSz: '0.004' }, status: 'open' } });
const req = (s, action, o = {}) => {
  const nonce = o.nonce ?? Date.now();
  return { account: s.wallet, agent: s.agent, key_id: s.key.key_id, action, nonce, expires_after: o.expiresAfter ?? nonce + 30000, purpose: 'test', terms_issued_at: 'termsAt' in o ? o.termsAt : s.termsAt };
};
const sign = (s, action, o = {}) => policy.sign(req(s, action, o), o.now ? { now: o.now } : undefined);
const refused = (code, why) => err => {
  assert.ok(err instanceof policy.SignRefused, `${err.constructor.name}: ${err.message}`);
  assert.equal(err.code, code, err.message);
  if (why) assert.match(err.message, why);
  return true;
};

test.after(() => DB && require('../src/config/db').getPool().end());

test('the terms: the account\'s own wallet\'s, fresh, for an agent Hyperliquid shows it approving; the latest kept', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await assert.rejects(sendTerms(s, { signer: ethers.Wallet.createRandom() }), err => err.status === 403 || /sign/i.test(err.message));
  await assert.rejects(sendTerms(s, { issuedAt: Date.now() - 60 * 60 * 1000 }), /./, 'signed an hour ago: not fresh');
  s.listed = false;
  await assert.rejects(sendTerms(s), refused('agent_not_approved'));
  s.listed = true;
  const first = Date.now();
  assert.equal((await sendTerms(s, { issuedAt: first })).stored, true);
  assert.equal((await sendTerms(s, { issuedAt: first + 5, limits: { max_trade_usd: 400 } })).terms.max_trade_usd, 400);
  await assert.rejects(sendTerms(s, { issuedAt: first + 1 }), refused('older_terms'), 'an older set never replaces a newer one');
  assert.equal((await policy.currentTerms(s.agent)).max_trade_usd, 400);
});

test('with no terms, closes and cancels are still signed; opens are not', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await assert.rejects(sign(s, H.orderAction([open()])), refused('no_terms'));
  await assert.rejects(sign(s, H.updateLeverageAction({ asset: BTC, isCross: false, leverage: 2 })), refused('no_terms'));
  const c = await sign(s, H.orderAction([close()]));
  assert.ok(c.payload.signature, 'a close is signed');
  // A stop-loss automatic trading placed, resting as order 7: its cancel is signed, by Hyperliquid's id or its own.
  const stop = stopAt();
  await sign(s, H.orderAction([stop]));
  rests(s, 7, stop.c);
  assert.ok((await sign(s, H.cancelAction([{ asset: BTC, oid: 7 }]))).payload.signature, 'a cancel is signed');
  assert.ok((await sign(s, { type: 'cancelByCloid', cancels: [{ asset: BTC, cloid: stop.c }] })).payload.signature, 'by its client id too');
  // Never one the user placed themselves (with no client id, or one this service never signed), nor one in another market.
  rests(s, 8, null);
  rests(s, 9, H.cloid());
  for (const oid of [8, 9, 10]) await assert.rejects(sign(s, H.cancelAction([{ asset: BTC, oid }])), refused('not_our_order'), `order ${oid}`);
  await assert.rejects(sign(s, { type: 'cancelByCloid', cancels: [{ asset: BTC, cloid: H.cloid() }] }), refused('not_our_order'));
  await assert.rejects(sign(s, { type: 'cancelByCloid', cancels: [{ asset: ATOM, cloid: stop.c }] }), refused('not_our_order'));
  await assert.rejects(sign(s, H.orderAction([close({ cloid: undefined })])), refused('no_cloid'), 'every order carries a client id');
  // The signature is the agent key's own, over the action as sent.
  assert.equal(H.recoverL1(c.payload.action, c.payload.signature, { nonce: c.payload.nonce, mainnet: false, expiresAfter: c.payload.expiresAfter }), s.agent);
  // Each signature is in the signing service's own log.
  const { rows } = await s.ledger.query('SELECT kind FROM signer.hl_signatures ORDER BY 1');
  assert.deepEqual(rows.map(r => r.kind), ['cancel', 'cancelByCloid', 'close', 'exits']);
});

test('an open: the order\'s form, the terms, the 24-hour amount and the client id signed once', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await sendTerms(s);
  // About $260: signed, and recorded against the 24 hours.
  const first = open();
  const r = await sign(s, H.orderAction([first]));
  assert.ok(r.payload.signature);
  assert.ok(r.checks.some(c => c.check === 'outside_price' && c.ok), 'the market rules ran, each check with its source');
  const { rows: [o] } = await s.ledger.query('SELECT * FROM signer.hl_opens WHERE cloid = $1', [first.c]);
  assert.equal(Math.round(Number(o.notional_usd)), Math.round(0.004 * MARK));
  await assert.rejects(sign(s, H.orderAction([{ ...first }])), refused('cloid_reused'), 'the same client id: signed once');

  // The order's form.
  await assert.rejects(sign(s, H.orderAction([open({ tif: 'Gtc' })])), refused('not_ioc'));
  await assert.rejects(sign(s, H.orderAction([open({ px: Math.round(MARK * 1.02) })])), refused('outside_band'));
  await assert.rejects(sign(s, H.orderAction([open({ cloid: null })])), refused('no_cloid'));
  await assert.rejects(sign(s, H.orderAction([open(), open()])), refused('one_open'));
  await assert.rejects(sign(s, H.orderAction([open()], { grouping: 'normalTpsl' })), refused('bad_grouping'));

  // The terms: per trade, leverage on the account, the 24 hours ($800).
  await assert.rejects(sign(s, H.orderAction([open({ sz: '0.009' })])), refused('over_trade_limit', /over the user's per-trade amount of \$500/));
  s.leverage = { type: 'cross', value: 2 };
  await assert.rejects(sign(s, H.orderAction([open()])), refused('over_leverage', /isolated margin/));
  s.leverage = { type: 'isolated', value: 10 };
  await assert.rejects(sign(s, H.orderAction([open()])), refused('over_leverage'));
  s.leverage = { type: 'isolated', value: 2 };
  await sign(s, H.orderAction([open({ sz: '0.0075' })])); // about $490: $751 in 24 hours
  await assert.rejects(sign(s, H.orderAction([open()])), refused('over_day_limit', /over the user's \$800 a day/));
  // Closing is never blocked by the 24 hours.
  assert.ok((await sign(s, H.orderAction([close()]))).payload.signature);
});

test('markets: only those in the terms, and a thin one only with the opt-in', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await sendTerms(s, { limits: { markets: ['ETH'] } });
  await assert.rejects(sign(s, H.orderAction([open()])), refused('market_not_allowed', /cover only ETH/));
  await sendTerms(s, { issuedAt: Date.now() + 1 });
  const atom = () => open({ asset: ATOM, px: (Number(META[1][ATOM].markPx) * 1.003).toFixed(4), sz: '100' });
  await assert.rejects(sign(s, H.orderAction([atom()])), err => refused('needs_opt_in', /thin markets is only for users who opt in/)(err) && err.checks.length > 0);
  await sendTerms(s, { issuedAt: Date.now() + 2, optIns: { thin: true } });
  assert.ok((await sign(s, H.orderAction([atom()]))).payload.signature, 'opted in: signed');
});

test('triggers, leverage, actions and signatures it never signs', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await sendTerms(s);
  const trig = (triggerPx, tpsl, px = triggerPx * 0.95) => H.orderWire({ asset: BTC, isBuy: false, px: String(Math.round(px)), sz: '0.004', reduceOnly: true, trigger: { triggerPx: String(Math.round(triggerPx)), isMarket: true, tpsl }, cloid: H.cloid() });
  // A long's stop below the mark and take-profit above it: signed. The other way round they'd fire at once.
  assert.ok((await sign(s, H.orderAction([trig(MARK * 0.95, 'sl')]))).payload.signature);
  assert.ok((await sign(s, H.orderAction([trig(MARK * 1.05, 'tp')]))).payload.signature);
  await assert.rejects(sign(s, H.orderAction([trig(MARK * 1.05, 'sl')])), refused('trigger_fires_now'));
  await assert.rejects(sign(s, H.orderAction([trig(MARK * 0.95, 'tp')])), refused('trigger_fires_now'));
  await assert.rejects(sign(s, H.orderAction([trig(MARK * 0.95, 'sl', MARK * 0.95 * 0.8)])), refused('trigger_too_wide'));
  // A trigger that isn't reduce-only could open a position: never signed.
  const opener = H.orderWire({ asset: BTC, isBuy: false, px: String(Math.round(MARK * 0.9)), sz: '0.004', reduceOnly: false, trigger: { triggerPx: String(Math.round(MARK * 0.95)), isMarket: true, tpsl: 'sl' }, cloid: H.cloid() });
  await assert.rejects(sign(s, H.orderAction([opener])), refused('not_reduce_only')); // the relay's rule, then the signing service's own
  // Leverage: isolated, at most the terms' cap.
  assert.ok((await sign(s, H.updateLeverageAction({ asset: BTC, isCross: false, leverage: 5 }))).payload.signature);
  await assert.rejects(sign(s, H.updateLeverageAction({ asset: BTC, isCross: false, leverage: 6 })), refused('over_leverage'));
  await assert.rejects(sign(s, H.updateLeverageAction({ asset: BTC, isCross: true, leverage: 2 })), err => err instanceof policy.SignRefused);
  // Anything but an order, cancel or leverage change; a signature that would live over a minute; a stale nonce.
  await assert.rejects(sign(s, { type: 'withdraw3', hyperliquidChain: 'Testnet', destination: s.wallet, amount: '1', time: Date.now() }), refused('action_not_signed'));
  await assert.rejects(sign(s, H.orderAction([close()]), { expiresAfter: Date.now() + 5 * 60 * 1000 }), refused('bad_request'));
  await assert.rejects(sign(s, H.orderAction([close()]), { nonce: Date.now() - 5 * 60 * 1000 }), refused('bad_request'));
  // An agent Hyperliquid no longer shows approved: nothing, not even a close (Hyperliquid would refuse it anyway).
  s.listed = false;
  await assert.rejects(sign(s, H.orderAction([close()])), refused('agent_not_approved'));
  s.listed = true;
  // A request naming its key both ways, or neither: nothing.
  await assert.rejects(policy.sign({ ...req(s, H.orderAction([close()])), key_version: 'projects/p/locations/l/keyRings/r/cryptoKeys/k/cryptoKeyVersions/1' }), refused('bad_request'));
  await assert.rejects(policy.sign({ ...req(s, H.orderAction([close()])), key_id: undefined }), refused('bad_request'));
  // Another key's id for this agent: nothing.
  await assert.rejects(policy.sign({ ...req(s, H.orderAction([close()])), key_id: `hl-agent-${'0'.repeat(32)}` }), refused('agent_key_mismatch'));
  // A key shredded by the signing service signs nothing.
  await require('../src/signer/keystore').shred({ venue: 'hyperliquid', key_id: s.key.key_id, account_id: String(s.key.account_id) });
  await assert.rejects(sign(s, H.orderAction([close()])), refused('agent_key_disabled'));
});

test('the terms in force: only those the trade service holds too; ended terms stop opens, never closes, stops or cancels', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await sendTerms(s);
  // The trade service holds other terms (older ones, where newer never reached it, or none): nothing that needs terms.
  await assert.rejects(sign(s, H.orderAction([open()]), { termsAt: s.termsAt - 1 }), refused('terms_not_current'));
  await assert.rejects(sign(s, H.orderAction([open()]), { termsAt: null }), refused('terms_not_current'));
  await assert.rejects(sign(s, H.updateLeverageAction({ asset: BTC, isCross: false, leverage: 2 }), { termsAt: null }), refused('terms_not_current'));
  assert.ok((await sign(s, H.orderAction([close()]), { termsAt: null })).payload.signature, 'a close needs no terms');
  assert.ok((await sign(s, H.orderAction([open()]))).payload.signature, 'the same terms: signed');

  // Once the terms have ended (the agent's approval still running): no opens or leverage changes; closes, stops and
  // cancels as ever.
  const later = Date.now() + 21 * DAY;
  const at = { now: later, nonce: later };
  await assert.rejects(sign(s, H.orderAction([open()]), at), refused('terms_ended'));
  await assert.rejects(sign(s, H.updateLeverageAction({ asset: BTC, isCross: false, leverage: 2 }), at), refused('terms_ended'));
  assert.ok((await sign(s, H.orderAction([close()]), at)).payload.signature, 'a close');
  const stop = stopAt();
  assert.ok((await sign(s, H.orderAction([stop]), at)).payload.signature, 'a stop-loss');
  rests(s, 7, stop.c);
  assert.ok((await sign(s, H.cancelAction([{ asset: BTC, oid: 7 }]), at)).payload.signature, 'a cancel');
});

test('the terms stay in force until the signature is made: newer terms arriving meanwhile refuse it, or wait for it', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await sendTerms(s);
  // A $400 open passes the $500 cap; while it's being checked the user sends terms with a $100 cap: not signed.
  const big = open({ sz: String((400 / MARK).toFixed(5)) });
  s.during = () => sendTerms(s, { limits: { max_trade_usd: 100 }, issuedAt: s.termsAt + 1000 });
  await assert.rejects(sign(s, H.orderAction([big])), refused('terms_not_current', /Newer terms arrived while this was checked/));
  assert.equal(s.during, null, 'the newer terms arrived mid-check');
  const { rows: [r] } = await s.ledger.query('SELECT issued_at FROM signer.hl_terms WHERE agent = $1', [s.agent]);
  assert.equal(Number(r.issued_at), s.termsAt);

  // Newer terms that arrive while a signature holds the terms wait for it, then replace them.
  let release;
  const held = new Promise(res => { release = res; });
  const signing = s.ledger.withAccount(s.wallet, async c => {
    assert.ok(await s.ledger.termsStill(c, s.agent, s.termsAt));
    await held;
  });
  await new Promise(res => setTimeout(res, 50));
  let stored = false;
  const newer = sendTerms(s, { issuedAt: s.termsAt + 1000 }).then(() => { stored = true; });
  await new Promise(res => setTimeout(res, 300));
  assert.equal(stored, false, 'waits for the signature');
  release();
  await signing;
  await newer;
  assert.equal(stored, true);
});

test('the book\'s share exactly: no allowance on top of it', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await sendTerms(s);
  // $1,000 within the band: 25% is $250, so an open of about $260 is refused (it would have passed with any slack).
  s.bookUsd = 1000;
  await assert.rejects(sign(s, H.orderAction([open()])), refused('over_book_share', /over 25% of BTC's book/));
  s.bookUsd = 1100; // $275
  assert.ok((await sign(s, H.orderAction([open()]))).payload.signature);
});
