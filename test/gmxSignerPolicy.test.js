/**
 * The signing service's rules for automatic GMX trading (signer/gmx.js), against Postgres (TEST_DATABASE_URL), a stand-in
 * KMS and stand-in GMX reads. What it signs is a transaction it built itself, so each test decodes the signed bytes:
 *   - the terms: only the account's own wallet's, fresh, for a key this service holds for GMX; the latest kept;
 *   - an open: to the SubaccountRouter only, the account as receiver and cancellation receiver, no callback, no swap,
 *     USDC, the automatic UI fee receiver, within the band, the terms' markets, per trade, 24 hours and leverage, thin
 *     markets only with the opt-in, and only while GMX lists the key and the fee's rate is within the cap;
 *   - a close: needs no terms in force, never more than the position; a cancel only of an automatic order;
 *   - a sweep: only to the account, only what the key holds less its gas;
 *   - gas, execution fee and gas price capped; a shredded key signs nothing.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
const { fakeKms, WRAP_KEY } = require('./helpers/fakeKms');
const AUTO_FEE = '0x' + 'a5'.repeat(20);
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', PUBLIC_URL: 'https://rektbull.test', DATABASE_URL: DB || '', KMS_AGENT_WRAP_KEY: WRAP_KEY,
  GMX_ENABLED: 'true', GMX_AUTO_ENABLED: 'true', GMX_AUTO_UI_FEE_RECEIVER: AUTO_FEE,
});
const G = require('../public/gmx-auto-core.js');
const C = require('../src/gmx/constants');
const S = require('../src/gmx/subaccount');
const chain = require('../src/gmx/chain');
const markets = require('../src/gmx/markets');
const rpc = require('../src/providers/rpc');
const keystore = require('../src/signer/keystore');
const gmx = require('../src/signer/gmx');

const DAY = 86400000;
const ETH = '0x70d95587d40a2caf56bd97485ab3eec10bee6336';
const BTC = '0x47c031236e19d024b42f8ae6780e44a573170703';
const PX = 1500n * 10n ** 12n; // $1,500 for an 18-decimal token, in GMX's 30-decimal price per unit
const USD = n => BigInt(Math.round(n * 1e6)) * 10n ** 24n;
const USDC = n => BigInt(Math.round(n * 1e6));
const FEE = 300000000000000n;
const GAS = { nonce: 0, max_fee_per_gas: '100000000', max_priority_fee_per_gas: '0', gas_limit: 4000000 };

const real = { status: S.status, market: markets.market, settings: chain.settings, positions: chain.positions, orders: chain.orders, evmRpc: rpc.evmRpc };
function stub(s) {
  S.status = async () => ({ listed: s.listed, expires_at: s.expiresAt ?? Math.floor(Date.now() / 1000) + 20 * 86400, max_count: 100, count: 3, top_up: 0n, disabled: false });
  markets.market = async a => {
    const m = { [ETH]: 'ETH', [BTC]: 'BTC' }[String(a).toLowerCase()];
    if (!m) return null;
    return { market: String(a).toLowerCase(), symbol: m, min_price: PX, max_price: PX + PX / 10000n, price_at: Date.now() - 1000, liquidity_long_usd: s.liquidity, liquidity_short_usd: s.liquidity };
  };
  chain.settings = async () => ({ UI_FEE_FACTOR: s.uiFee, MAX_UI_FEE_FACTOR: 10n ** 27n });
  chain.positions = async () => s.positions;
  chain.orders = async () => s.orders;
  rpc.evmRpc = async (_c, method) => {
    if (method === 'eth_getBalance') return '0x' + s.balance.toString(16);
    if (method === 'eth_getTransactionCount') return '0x' + s.nonce.toString(16);
    throw new Error(`unexpected ${method}`);
  };
}
test.after(() => { Object.assign(S, { status: real.status }); Object.assign(markets, { market: real.market }); Object.assign(chain, { settings: real.settings, positions: real.positions, orders: real.orders }); rpc.evmRpc = real.evmRpc; });
test.after(() => DB && require('../src/config/db').getPool().end());

async function setup(t) {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const ledger = require('../src/signer/ledger');
  await ledger.resetForTests();
  await ledger.migrate();
  t.after(() => ledger.end());
  keystore.setClientForTests(fakeKms());
  t.after(() => keystore.setClientForTests(null));
  const user = ethers.Wallet.createRandom();
  const s = { db, ledger, user, account: user.address.toLowerCase(), listed: true, liquidity: 30e6, uiFee: 5n * 10n ** 26n, positions: [], orders: [], balance: 10n ** 16n, nonce: 0 };
  stub(s);
  s.keyId = `gmx-sub-${crypto.randomBytes(16).toString('hex')}`;
  s.sub = (await keystore.make({ venue: 'gmx', key_id: s.keyId, account_id: '41' })).address;
  return s;
}

async function signTerms(s, o = {}) {
  const t = {
    venue: G.VENUE, account: s.user.address, subaccount: o.subaccount || s.sub, validUntil: o.validUntil ?? Date.now() + 20 * DAY,
    maxTradeUsd: o.maxTradeUsd ?? 500, maxDayUsd: o.maxDayUsd ?? 800, maxLeverage: o.maxLeverage ?? 5, markets: o.markets ?? [],
    thinMarkets: o.thinMarkets === true, issuedAt: o.issuedAt ?? Date.now(),
  };
  const d = G.typedData(t, 42161);
  const signature = await (o.signer || s.user).signTypedData(d.domain, d.types, d.message);
  return { terms: t, chain_id: 42161, signature };
}
async function sendTerms(s, o) {
  const r = await gmx.receiveTerms(await signTerms(s, o));
  s.termsAt = r.terms.issued_at;
  return r;
}

const base = (s, kind, body, o = {}) => ({ kind, account: s.account, subaccount: s.sub, key_id: s.keyId, terms_issued_at: s.termsAt, gas: { ...GAS, ...o.gas }, purpose: 'test', [kind]: body });
const openReq = (s, o = {}) => base(s, 'open', {
  market: o.market || ETH, is_long: o.is_long ?? true, size_usd: String(o.size ?? 400), collateral_usdc: String(USDC(o.collateral ?? 100)),
  acceptable_price: String(o.acceptable ?? (PX * 10030n) / 10000n), execution_fee: String(o.fee ?? FEE),
}, o);
const refused = (code, why) => err => {
  assert.ok(err instanceof gmx.SignRefused || err.code === code, `${err.constructor.name}: ${err.message}`);
  assert.equal(err.code, code, err.message);
  if (why) assert.match(err.message, why);
  return true;
};

/** The signed transaction, decoded: who signed it, where it goes, and the order inside it. */
function decode(raw) {
  const tx = ethers.Transaction.from(raw);
  const out = { from: tx.from.toLowerCase(), to: tx.to.toLowerCase(), value: tx.value, chainId: Number(tx.chainId), gasLimit: tx.gasLimit, maxFeePerGas: tx.maxFeePerGas, data: tx.data };
  if (tx.data !== '0x') {
    const top = S.ROUTER.parseTransaction({ data: tx.data });
    out.fn = top.name;
    if (top.name === 'multicall') {
      out.calls = top.args[0].map(d => S.ROUTER.parseTransaction({ data: d }));
    }
  }
  return out;
}

test('the terms: the account\'s own wallet\'s, fresh, for a key this service holds; the latest kept', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  const other = ethers.Wallet.createRandom();
  await assert.rejects(gmx.receiveTerms(await signTerms(s, { signer: other })), refused('wrong_signer'));
  await assert.rejects(gmx.receiveTerms(await signTerms(s, { issuedAt: Date.now() - 60 * 60 * 1000 })), refused('stale_terms'));
  await assert.rejects(gmx.receiveTerms(await signTerms(s, { subaccount: other.address })), refused('unknown_key'), 'a key this service doesn\'t hold');
  await assert.rejects(gmx.receiveTerms(await signTerms(s, { validUntil: Date.now() + 31 * DAY })), refused('bad_terms'));
  await assert.rejects(gmx.receiveTerms(await signTerms(s, { maxLeverage: 21 })), refused('bad_terms'), 'over GMX_AUTO_MAX_LEVERAGE');
  const first = Date.now();
  assert.equal((await sendTerms(s, { issuedAt: first })).stored, true);
  assert.equal((await sendTerms(s, { issuedAt: first + 5, maxTradeUsd: 400 })).terms.max_trade_usd, 400);
  await assert.rejects(gmx.receiveTerms(await signTerms(s, { issuedAt: first + 1 })), refused('older_terms'));
});

test('an open: built here, to the SubaccountRouter, paying only the account, under the terms', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await assert.rejects(gmx.sign(openReq(s)), refused('no_terms'), 'no terms, no signature');
  await sendTerms(s, { markets: [ETH] });

  const r = await gmx.sign(openReq(s));
  const d = decode(r.raw);
  assert.equal(r.tx_hash, ethers.keccak256(r.raw));
  assert.equal(d.from, s.sub, 'signed by the grant\'s own key');
  assert.equal(d.to, S.SUBACCOUNT_ROUTER.toLowerCase());
  assert.equal(d.chainId, 42161);
  assert.equal(d.value, FEE, 'the transaction carries only the execution fee');
  assert.equal(d.fn, 'multicall');
  assert.deepEqual(d.calls.map(c => c.name), ['sendWnt', 'createOrder']);
  assert.equal(d.calls[0].args[0].toLowerCase(), C.ADDRESSES.orderVault);
  assert.equal(d.calls[0].args[1], FEE);
  const [acct, p] = d.calls[1].args;
  assert.equal(acct.toLowerCase(), s.account);
  assert.equal(p.addresses.receiver.toLowerCase(), s.account);
  assert.equal(p.addresses.cancellationReceiver.toLowerCase(), s.account);
  assert.equal(p.addresses.callbackContract, ethers.ZeroAddress);
  assert.equal(p.addresses.uiFeeReceiver.toLowerCase(), AUTO_FEE);
  assert.equal(p.addresses.market.toLowerCase(), ETH);
  assert.equal(p.addresses.initialCollateralToken.toLowerCase(), C.ADDRESSES.usdc);
  assert.equal(p.addresses.swapPath.length, 0);
  assert.equal(Number(p.orderType), C.ORDER_TYPE.MarketIncrease);
  assert.equal(p.numbers.sizeDeltaUsd, USD(400));
  assert.equal(p.numbers.initialCollateralDeltaAmount, USDC(100));
  assert.equal(p.numbers.executionFee, FEE);
  assert.equal(p.numbers.callbackGasLimit, 0n);
  const { rows: [logged] } = await s.ledger.query('SELECT * FROM signer.gmx_signatures');
  assert.equal(logged.kind, 'open');
  const { rows: [counted] } = await s.ledger.query('SELECT size_usd FROM signer.gmx_opens');
  assert.equal(Number(counted.size_usd), 400);

  await assert.rejects(gmx.sign(openReq(s, { market: BTC })), refused('market_not_allowed'));
  await assert.rejects(gmx.sign(openReq(s, { size: 600, collateral: 200 })), refused('over_trade_limit'));
  await assert.rejects(gmx.sign(openReq(s, { size: 450 })), refused('over_day_limit'), '$400 signed already, $800 a day');
  await assert.rejects(gmx.sign(openReq(s, { size: 300, collateral: 50 })), refused('over_leverage'), '6x over the 5x cap');
  await assert.rejects(gmx.sign(openReq(s, { acceptable: (PX * 10100n) / 10000n })), refused('outside_band'), '1% over the price');
  await assert.rejects(gmx.sign(openReq(s, { is_long: false, acceptable: (PX * 9900n) / 10000n })), refused('outside_band'), 'a short accepting 1% under');
  await assert.rejects(gmx.sign(openReq(s, { fee: 3n * 10n ** 15n })), refused('over_execution_fee'));
  await assert.rejects(gmx.sign(openReq(s, { gas: { max_fee_per_gas: String(2n * 10n ** 9n) } })), refused('over_gas_price'));
  await assert.rejects(gmx.sign(openReq(s, { gas: { gas_limit: 7_000_000 } })), refused('over_gas_limit'));
  await assert.rejects(gmx.sign({ ...openReq(s), kind: 'withdraw' }), refused('action_not_signed'));
  await assert.rejects(gmx.sign({ ...openReq(s), terms_issued_at: s.termsAt - 1 }), refused('terms_not_current'));

  s.uiFee = 6n * 10n ** 26n; // 0.06%: over GMX_AUTO_UI_FEE_TENTHS_BPS
  await assert.rejects(gmx.sign(openReq(s, { size: 100 })), refused('fee_too_high'));
  s.uiFee = 5n * 10n ** 26n;
  s.listed = false;
  await assert.rejects(gmx.sign(openReq(s, { size: 100 })), refused('subaccount_not_approved'), 'GMX doesn\'t list the key');
  s.listed = true;
  s.liquidity = 100000;
  await assert.rejects(gmx.sign(openReq(s, { size: 100 })), refused('needs_opt_in'), 'a thin market without the opt-in');
  await sendTerms(s, { markets: [ETH], thinMarkets: true, issuedAt: Date.now() + 1 });
  assert.ok((await gmx.sign(openReq(s, { size: 100 }))).raw, 'with the opt-in');
  s.nonce = 1;
  await assert.rejects(gmx.sign(openReq(s, { size: 10, collateral: 10 })), refused('wrong_nonce'), 'only at the key\'s next nonce');
  assert.ok((await gmx.sign(openReq(s, { size: 10, collateral: 10, gas: { nonce: 1 } }))).raw);
  s.expiresAt = Math.floor(Date.now() / 1000) + 25 * 86400; // GMX lets the key trade past the terms' 20 days
  await assert.rejects(gmx.sign(openReq(s, { size: 10, collateral: 10, gas: { nonce: 1 } })), refused('expiry_past_terms'));
});

test('a close needs no terms in force and never exceeds the position; a cancel only of an automatic order', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await sendTerms(s, { validUntil: Date.now() + 60 * 1000 });
  const later = Date.now() + 5 * 60 * 1000; // the terms have ended
  const closeReq = size => base(s, 'close', { market: ETH, is_long: true, size_usd: String(size), acceptable_price: String((PX * 9970n) / 10000n), execution_fee: String(FEE) });
  await assert.rejects(gmx.sign(openReq(s), { now: later }), refused('terms_ended'));
  await assert.rejects(gmx.sign(closeReq(100), { now: later }), refused('no_position'));
  s.positions = [{ market: ETH, is_long: true, collateral_token: C.ADDRESSES.usdc, size_usd: USD(250) }];
  await assert.rejects(gmx.sign(closeReq(300), { now: later }), refused('over_position'));
  const d = decode((await gmx.sign(closeReq(250), { now: later })).raw);
  const p = d.calls[1].args[1];
  assert.equal(Number(p.orderType), C.ORDER_TYPE.MarketDecrease);
  assert.equal(p.addresses.receiver.toLowerCase(), s.account, 'what the close frees goes to the account');
  assert.equal(p.numbers.initialCollateralDeltaAmount, 0n);

  // A stop-loss: on the losing side only, at most 3% past its trigger, never over the position; ended terms don't stop it.
  const stopReq = (o = {}) => base(s, 'stop', { market: ETH, is_long: true, size_usd: String(o.size ?? 250), trigger_price: String(o.trigger ?? (PX * 95n) / 100n), acceptable_price: String(o.acceptable ?? (PX * 95n * 99n) / 10000n), execution_fee: String(FEE) });
  const st = decode((await gmx.sign(stopReq(), { now: later })).raw).calls[1].args[1];
  assert.equal(Number(st.orderType), C.ORDER_TYPE.StopLossDecrease);
  assert.equal(st.numbers.triggerPrice, (PX * 95n) / 100n);
  assert.equal(st.autoCancel, true, 'GMX cancels it once the position closes');
  assert.equal(st.addresses.uiFeeReceiver.toLowerCase(), AUTO_FEE, 'so the key can cancel it, as an automatic order');
  await assert.rejects(gmx.sign(stopReq({ trigger: (PX * 105n) / 100n, acceptable: (PX * 104n) / 100n }), { now: later }), refused('bad_trigger'), 'a long\'s stop above the price would close it at once');
  await assert.rejects(gmx.sign(stopReq({ acceptable: (PX * 95n * 96n) / 10000n }), { now: later }), refused('outside_band'), '4% past the trigger');
  await assert.rejects(gmx.sign(stopReq({ size: 300 }), { now: later }), refused('over_position'));
  await assert.rejects(gmx.sign(stopReq({ trigger: 0, acceptable: 0 }), { now: later }), refused('bad_trigger'), 'a trigger of zero is no stop-loss (#219 review)');

  const key = '0x' + 'ab'.repeat(32);
  const cancel = base(s, 'cancel', { order_key: key }, { gas: { gas_limit: 1_000_000 } });
  s.orders = [{ key, ui_fee_receiver: '0x' + '11'.repeat(20) }];
  await assert.rejects(gmx.sign(cancel), refused('no_order'), 'the user\'s own order is never cancelled by the key');
  s.orders = [{ key, ui_fee_receiver: AUTO_FEE }];
  const c = decode((await gmx.sign(cancel)).raw);
  assert.equal(c.fn, 'cancelOrder');
  assert.equal(c.value, 0n);
});

test('a sweep goes only to the account, only what the key holds less its gas; a shredded key signs nothing', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await sendTerms(s);
  const sweep = value => base(s, 'sweep', { value: String(value) }, { gas: { gas_limit: 21000 } });
  const gasCost = 21000n * 100000000n;
  await assert.rejects(gmx.sign(sweep(s.balance)), refused('over_balance'));
  const d = decode((await gmx.sign(sweep(s.balance - gasCost))).raw);
  assert.equal(d.to, s.account, 'only to the account that signed the terms');
  assert.equal(d.data, '0x');
  assert.equal(d.value, s.balance - gasCost);
  await assert.rejects(gmx.sign({ ...sweep(1000), account: ethers.Wallet.createRandom().address.toLowerCase() }), refused('wrong_account'), 'never to another address');
  // Arbitrum's gas for a transfer is over 21,000 (its L1 data cost): the estimate is signed, and paid for out of the value.
  const arb = 32000n;
  const big = { ...sweep(s.balance - 21000n * 100000000n), gas: { ...sweep(0).gas, gas_limit: Number(arb) } };
  await assert.rejects(gmx.sign(big), refused('over_balance'), 'the gas still comes out of what the key holds');
  const d2 = decode((await gmx.sign({ ...big, sweep: { value: String(s.balance - arb * 100000000n) } })).raw);
  assert.equal(d2.to, s.account);
  assert.equal(d2.value, s.balance - arb * 100000000n);

  await keystore.shred({ venue: 'gmx', key_id: s.keyId, account_id: '41', reason: 'test' });
  await assert.rejects(gmx.sign(sweep(1000)), refused('agent_key_disabled'));
  await assert.rejects(keystore.live(s.keyId, s.sub, 'hyperliquid'), /agent key RektBull made|another venue/, 'a GMX key never signs for Hyperliquid');
});
