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
const AT = 1764000000; // the position's last increase (GMX's increasedAtTime) a close or stop-loss is sized against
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
  rpc.evmRpc = async (_c, method, params) => {
    if (method === 'eth_getBalance') return '0x' + s.balance.toString(16);
    if (method === 'eth_getTransactionCount') return '0x' + (params?.[1] === 'latest' && s.mined !== undefined ? s.mined : s.nonce).toString(16);
    if (method === 'eth_estimateGas') return '0x7a120';
    if (method === 'eth_sendRawTransaction') { s.sent.push(params[0]); return ethers.keccak256(params[0]); } // sent by the signing service itself
    if (method === 'eth_getTransactionReceipt') return s.receipts[params[0]] || null;
    if (method === 'eth_getTransactionByHash') return s.txs[params[0]] || null;
    if (method === 'eth_getLogs') return s.logs.filter(l => l.blockNumber === params[0].fromBlock && l.topics[2] === params[0].topics[2]);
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
  const s = { db, ledger, user, account: user.address.toLowerCase(), listed: true, liquidity: 30e6, uiFee: 5n * 10n ** 26n, positions: [], orders: [], balance: 10n ** 16n, nonce: 0, sent: [], receipts: {}, txs: {}, logs: [] };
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

let intents = 0;
const base = (s, kind, body, o = {}) => ({ kind, account: s.account, subaccount: s.sub, key_id: s.keyId, terms_issued_at: s.termsAt, gas: { ...GAS, ...o.gas }, purpose: 'test', intent: o.intent || `test:${++intents}`, requested_at: o.requested_at || new Date().toISOString(), [kind]: body });
const openReq = (s, o = {}) => base(s, 'open', {
  market: o.market || ETH, is_long: o.is_long ?? true, size_usd: String(o.size ?? 400), collateral_usdc: String(USDC(o.collateral ?? 100)),
  acceptable_price: String(o.acceptable ?? (PX * 10030n) / 10000n), execution_fee: String(o.fee ?? FEE),
}, o);
/** Mined, with GMX's OrderCreated for `key` in `account`'s orders: a stop-loss transaction's receipt. */
const createdReceipt = (account, key, status = '0x1') => ({ status, logs: [{ address: C.ADDRESSES.eventEmitter, topics: [chain.EVENT_LOG2, chain.ORDER_CREATED, key, ethers.zeroPadValue(account, 32).toLowerCase()], data: '0x' }] });
const refused = (code, why) => err => {
  assert.ok(err instanceof gmx.SignRefused || err.code === code, `${err.constructor.name}: ${err.message}`);
  assert.equal(err.code, code, err.message);
  if (why) assert.match(err.message, why);
  return true;
};

/** What the signing service sent for an answer (it sends what it signs, and hands back only the hash). */
const rawOf = (s, r) => { assert.equal(r.raw, undefined, 'never handed back'); const x = s.sent.find(t => ethers.keccak256(t) === r.tx_hash); assert.ok(x, 'sent'); return x; };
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
  const d = decode(rawOf(s, r));
  assert.equal(r.sent, true);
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
  assert.ok((await gmx.sign(openReq(s, { size: 100 }))).tx_hash, 'with the opt-in');
  // The very same open asked for again under another intent, at the same nonce (the node didn't take the first): a
  // refusal, never a crash on the record of signed opens (CI's property test, seed 491607702).
  await assert.rejects(gmx.sign(openReq(s, { size: 100 })), refused('already_signed'), 'the same open isn\'t signed twice');
  s.nonce = 1;
  await assert.rejects(gmx.sign(openReq(s, { size: 10, collateral: 10 })), refused('wrong_nonce'), 'only at the key\'s next nonce');
  assert.ok((await gmx.sign(openReq(s, { size: 10, collateral: 10, gas: { nonce: 1 } }))).tx_hash);
  s.expiresAt = Math.floor(Date.now() / 1000) + 25 * 86400; // GMX lets the key trade past the terms' 20 days
  await assert.rejects(gmx.sign(openReq(s, { size: 10, collateral: 10, gas: { nonce: 1 } })), refused('expiry_past_terms'));
});

test('a close needs no terms in force and never exceeds the position; a cancel only of an automatic order', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await sendTerms(s, { validUntil: Date.now() + 60 * 1000 });
  const later = Date.now() + 5 * 60 * 1000; // the terms have ended
  const closeReq = size => base(s, 'close', { market: ETH, is_long: true, size_usd: String(size), acceptable_price: String((PX * 9970n) / 10000n), execution_fee: String(FEE), position_increased_at: AT });
  await assert.rejects(gmx.sign(openReq(s), { now: later }), refused('terms_ended'));
  await assert.rejects(gmx.sign(closeReq(100), { now: later }), refused('no_position'));
  s.positions = [{ market: ETH, is_long: true, collateral_token: C.ADDRESSES.usdc, size_usd: USD(250), increased_at: AT }];
  await assert.rejects(gmx.sign(closeReq(300), { now: later }), refused('over_position'));
  const d = decode(rawOf(s, await gmx.sign(closeReq(250), { now: later })));
  const p = d.calls[1].args[1];
  assert.equal(Number(p.orderType), C.ORDER_TYPE.MarketDecrease);
  assert.equal(p.addresses.receiver.toLowerCase(), s.account, 'what the close frees goes to the account');
  assert.equal(p.numbers.initialCollateralDeltaAmount, 0n);

  // A stop-loss: on the losing side only, at most 3% past its trigger, never over the position; ended terms don't stop it.
  const stopReq = (o = {}) => base(s, 'stop', { market: ETH, is_long: true, size_usd: String(o.size ?? 250), trigger_price: String(o.trigger ?? (PX * 95n) / 100n), acceptable_price: String(o.acceptable ?? (PX * 95n * 99n) / 10000n), execution_fee: String(FEE), position_increased_at: AT });
  const st = decode(rawOf(s, await gmx.sign(stopReq(), { now: later }))).calls[1].args[1];
  assert.equal(Number(st.orderType), C.ORDER_TYPE.StopLossDecrease);
  assert.equal(st.numbers.triggerPrice, (PX * 95n) / 100n);
  assert.equal(st.autoCancel, true, 'GMX cancels it once the position closes');
  assert.equal(st.addresses.uiFeeReceiver.toLowerCase(), AUTO_FEE, 'so the key can cancel it, as an automatic order');
  await assert.rejects(gmx.sign(stopReq({ trigger: (PX * 105n) / 100n, acceptable: (PX * 104n) / 100n }), { now: later }), refused('bad_trigger'), 'a long\'s stop above the price would close it at once');
  await assert.rejects(gmx.sign(stopReq({ acceptable: (PX * 95n * 96n) / 10000n }), { now: later }), refused('outside_band'), '4% past the trigger');
  await assert.rejects(gmx.sign(stopReq({ size: 300 }), { now: later }), refused('over_position'));
  await assert.rejects(gmx.sign(stopReq({ trigger: 0, acceptable: 0 }), { now: later }), refused('bad_trigger'), 'a trigger of zero is no stop-loss (#219 review)');
  // Only on the position it was sized against (the #260 review): the user closed it and opened the same position again
  // (a later increase) before the stop-loss or close was signed, so neither lands on the new one; one sent without the
  // position's last increase is refused too.
  s.positions = [{ market: ETH, is_long: true, collateral_token: C.ADDRESSES.usdc, size_usd: USD(250), increased_at: AT + 60 }];
  await assert.rejects(gmx.sign(stopReq(), { now: later }), refused('position_changed'), 'a stop-loss on a position opened again since');
  await assert.rejects(gmx.sign(closeReq(250), { now: later }), refused('position_changed'), 'a close of a position opened again since');
  const { position_increased_at: _, ...unsized } = stopReq().stop;
  await assert.rejects(gmx.sign({ ...stopReq(), stop: unsized }, { now: later }), refused('bad_request'), 'a stop-loss without the position it was sized on');
  s.positions = [{ market: ETH, is_long: true, collateral_token: C.ADDRESSES.usdc, size_usd: USD(250), increased_at: AT }];

  const key = '0x' + 'ab'.repeat(32);
  const stopTx = (await gmx.sign(stopReq(), { now: later })).tx_hash;
  s.receipts[stopTx] = createdReceipt(s.account, key);
  const cancel = base(s, 'cancel', { order_key: key, order_tx: stopTx }, { gas: { gas_limit: 1_000_000 } });
  s.orders = [{ key, ui_fee_receiver: '0x' + '11'.repeat(20), order_type: C.ORDER_TYPE.LimitDecrease }];
  await assert.rejects(gmx.sign(cancel), refused('no_order'), 'the user\'s own order is never cancelled by the key');
  s.orders = [{ key, ui_fee_receiver: AUTO_FEE, order_type: C.ORDER_TYPE.StopLossDecrease }];
  const c = decode(rawOf(s, await gmx.sign(cancel)));
  assert.equal(c.fn, 'cancelOrder');
  assert.equal(c.value, 0n);
});

test('a sweep goes only to the account, only what the key holds less its gas; a shredded key signs nothing', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await sendTerms(s);
  const sweep = value => base(s, 'sweep', { value: String(value) }, { gas: { gas_limit: 21000 } });
  const gasCost = 21000n * 100000000n;
  await assert.rejects(gmx.sign(sweep(s.balance)), refused('over_balance'));
  const d = decode(rawOf(s, await gmx.sign(sweep(s.balance - gasCost))));
  assert.equal(d.to, s.account, 'only to the account that signed the terms');
  assert.equal(d.data, '0x');
  assert.equal(d.value, s.balance - gasCost);
  await assert.rejects(gmx.sign({ ...sweep(1000), account: ethers.Wallet.createRandom().address.toLowerCase() }), refused('wrong_account'), 'never to another address');
  // Arbitrum's gas for a transfer is over 21,000 (its L1 data cost): the estimate is signed, and paid for out of the value.
  const arb = 32000n;
  const big = { ...sweep(s.balance - 21000n * 100000000n), gas: { ...sweep(0).gas, gas_limit: Number(arb) } };
  await assert.rejects(gmx.sign(big), refused('over_balance'), 'the gas still comes out of what the key holds');
  const d2 = decode(rawOf(s, await gmx.sign({ ...big, sweep: { value: String(s.balance - arb * 100000000n) } })));
  assert.equal(d2.to, s.account);
  assert.equal(d2.value, s.balance - arb * 100000000n);

  // An open stuck unmined at nonce 0 (the key's next is 1): the sweep may take its nonce, replacing it, and no other.
  s.mined = 0; s.nonce = 1;
  assert.equal(ethers.Transaction.from(rawOf(s, await gmx.sign({ ...sweep(1000), gas: { ...sweep(0).gas, nonce: 0 } }))).nonce, 0, 'at the last mined nonce');
  assert.equal(ethers.Transaction.from(rawOf(s, await gmx.sign({ ...sweep(1000), gas: { ...sweep(0).gas, nonce: 1 } }))).nonce, 1, 'or the next');
  await assert.rejects(gmx.sign({ ...sweep(1000), gas: { ...sweep(0).gas, nonce: 2 } }), refused('wrong_nonce'));
  await assert.rejects(gmx.sign(openReq(s, { gas: { nonce: 0 } })), refused('wrong_nonce'), 'only a sweep replaces');
  s.mined = undefined; s.nonce = 0;

  await keystore.shred({ venue: 'gmx', key_id: s.keyId, account_id: '41', reason: 'test' });
  await assert.rejects(gmx.sign(sweep(1000)), refused('agent_key_disabled'));
  await assert.rejects(keystore.live(s.keyId, s.sub, 'hyperliquid'), /agent key RektBull made|another venue/, 'a GMX key never signs for Hyperliquid');
});

test('it sends what it signs itself; sent again only as signed, and an open only for minutes, under its own terms', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await sendTerms(s);
  s.positions = [{ market: ETH, is_long: true, collateral_token: C.ADDRESSES.usdc, size_usd: USD(250), increased_at: AT }];
  const open = await gmx.sign(openReq(s));
  const close = await gmx.sign(base(s, 'close', { market: ETH, is_long: true, size_usd: '250', acceptable_price: String((PX * 9970n) / 10000n), execution_fee: String(FEE), position_increased_at: AT }));
  assert.equal(s.sent.length, 2, 'each sent once, by the signing service');
  // Sent again on the trade service's asking: exactly as signed.
  for (const r of [open, close]) {
    await gmx.rebroadcast({ subaccount: s.sub, tx_hash: r.tx_hash });
    assert.equal(ethers.keccak256(s.sent.at(-1)), r.tx_hash);
  }
  await assert.rejects(gmx.rebroadcast({ subaccount: s.sub, tx_hash: '0x' + '12'.repeat(32) }), refused('unknown_tx'));
  await assert.rejects(gmx.rebroadcast({ subaccount: ethers.Wallet.createRandom().address.toLowerCase(), tx_hash: open.tx_hash }), refused('unknown_tx'), 'only for its own key');
  // An open past OPEN_PUSH_MS, or once the terms have ended: left to land or be replaced, never pushed. A close always.
  const later = { now: Date.now() + gmx.OPEN_PUSH_MS + 1000 };
  await assert.rejects(gmx.rebroadcast({ subaccount: s.sub, tx_hash: open.tx_hash }, later), refused('stale_open'));
  await assert.rejects(gmx.rebroadcast({ subaccount: s.sub, tx_hash: open.tx_hash }, { now: Date.now() + 21 * DAY }), refused('stale_open'));
  assert.equal((await gmx.rebroadcast({ subaccount: s.sub, tx_hash: close.tx_hash }, later)).sent, true);
  // Newer terms: the unmined open is replaced at its nonce (a transfer of nothing to the account, at a higher fee), and
  // never sent again.
  const before = s.sent.length;
  const r = await sendTerms(s, { issuedAt: Date.now() + 1000 });
  assert.equal(r.replaced?.length, 1, JSON.stringify(r.replaced));
  const rep = ethers.Transaction.from(s.sent.at(-1));
  const was = ethers.Transaction.from(s.sent.find(x => ethers.keccak256(x) === open.tx_hash));
  assert.equal(s.sent.length, before + 1);
  assert.deepEqual([rep.nonce, rep.to.toLowerCase(), rep.value, rep.data, rep.from.toLowerCase()], [was.nonce, s.account, 0n, '0x', s.sub]);
  assert.ok(rep.maxFeePerGas > was.maxFeePerGas && rep.maxPriorityFeePerGas > was.maxPriorityFeePerGas, 'at a higher fee, so nodes take it in its place');
  await assert.rejects(gmx.rebroadcast({ subaccount: s.sub, tx_hash: open.tx_hash }), refused('stale_open'));
  // Each replacement is a signature like any other: logged first (the daily KMS check counts it).
  const { rows } = await s.ledger.query(`SELECT kind FROM signer.gmx_signatures WHERE kind = 'replace'`);
  assert.equal(rows.length, 1);
});

test('#260 review: a request is signed only within a minute of its claim; later, nothing is kept or sent', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await sendTerms(s);
  s.positions = [{ market: ETH, is_long: true, collateral_token: C.ADDRESSES.usdc, size_usd: USD(250), increased_at: AT }];
  const closeReq = (o = {}) => base(s, 'close', { market: ETH, is_long: true, size_usd: '250', acceptable_price: String((PX * 9970n) / 10000n), execution_fee: String(FEE), position_increased_at: AT }, o);
  const { requested_at: _, ...unclaimed } = closeReq();
  await assert.rejects(gmx.sign(unclaimed), refused('bad_request'), 'a close names when it was claimed');
  await assert.rejects(gmx.sign({ ...closeReq(), requested_at: 'soon' }), refused('bad_request'));
  // Claimed over a minute ago (the trade service's answer may have timed out, and its claim be given back since).
  const late = closeReq({ intent: 'gmx:late-1', requested_at: new Date(Date.now() - gmx.SIGN_WITHIN_MS - 5000).toISOString() });
  const before = s.sent.length;
  await assert.rejects(gmx.sign(late), refused('request_expired'));
  assert.equal(s.sent.length, before, 'nothing sent');
  await assert.rejects(gmx.signedIntent({ subaccount: s.sub, intent: 'gmx:late-1' }), refused('unknown_intent'), 'nothing kept for it');
  // The same intent claimed afresh signs, at the same nonce.
  const fresh = await gmx.sign(closeReq({ intent: 'gmx:late-1' }));
  assert.equal(ethers.Transaction.from(rawOf(s, fresh)).nonce, GAS.nonce, 'at the nonce the late request would have used');
  // One signed in time whose commit was held up past sendWithinMs (the trade service's lookup may have found nothing
  // meanwhile): kept, but not sent by that request (#260 review). sendWithinMs is set to nothing here to stand for it.
  const was = gmx.LIMITS.sendWithinMs;
  gmx.LIMITS.sendWithinMs = 0;
  s.nonce = GAS.nonce + 1; // the fresh close took the key's nonce
  try {
    const sentBefore = s.sent.length;
    const r = await gmx.sign(closeReq({ intent: 'gmx:held-1', requested_at: new Date(Date.now() - 1000).toISOString(), gas: { nonce: GAS.nonce + 1 } }));
    assert.equal(r.sent, false, 'not sent');
    assert.equal(s.sent.length, sentBefore, 'nothing broadcast');
    assert.deepEqual(await gmx.signedIntent({ subaccount: s.sub, intent: 'gmx:held-1' }), { tx_hash: r.tx_hash, kind: 'close' }, 'kept: asked again for this intent, it\'s this one');
    // A request for that intent, itself held up past sendWithinMs (as one waiting on the account's lock while the
    // first one's commit stalled), gets that transaction but doesn't send it either (#260 review).
    const again = await gmx.sign(closeReq({ intent: 'gmx:held-1', requested_at: new Date(Date.now() - 1000).toISOString(), gas: { nonce: GAS.nonce + 1 } }));
    assert.equal(again.tx_hash, r.tx_hash, 'the same transaction');
    assert.equal(again.sent, false, 'not sent by a late request');
    assert.equal(s.sent.length, sentBefore, 'still nothing broadcast');
  } finally { gmx.LIMITS.sendWithinMs = was; }
});

test('#255 review: one transaction per intent: asked again (its answer lost), the same one, never a second at the next nonce', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await sendTerms(s);
  await assert.rejects(gmx.sign({ ...openReq(s), intent: undefined }), refused('bad_request'), 'an order names its intent');
  const ask = openReq(s, { intent: 'gmx:intent-1' });
  const first = await gmx.sign(ask);
  const sent = s.sent.length;
  const { rows: [{ n: rows0 }] } = await s.ledger.query('SELECT count(*)::int AS n FROM signer.gmx_signatures');
  // Asked again, at the key's next nonce (the first is on its way): the first transaction, sent again as signed.
  const again = await gmx.sign({ ...ask, gas: { ...ask.gas, nonce: ask.gas.nonce + 1 } });
  assert.equal(again.tx_hash, first.tx_hash, 'the transaction signed for it');
  assert.equal(again.sent, true);
  assert.ok(again.checks.some(c => c.check === 'intent' && c.signed_before));
  assert.equal(ethers.keccak256(s.sent.at(-1)), first.tx_hash, 'sent again exactly as signed');
  assert.equal(s.sent.length, sent + 1);
  const { rows: [{ n: rows1 }] } = await s.ledger.query('SELECT count(*)::int AS n FROM signer.gmx_signatures');
  assert.equal(rows1, rows0, 'nothing new signed');
  // An open asked again after OPEN_PUSH_MS: its hash, not pushed again.
  const late = await gmx.sign(ask, { now: Date.now() + gmx.OPEN_PUSH_MS + 1000 });
  assert.deepEqual([late.tx_hash, late.sent], [first.tx_hash, false]);
  // The same intent for another kind of order, or another account: refused.
  await assert.rejects(gmx.sign({ ...base(s, 'cancel', { order_key: '0x' + 'ab'.repeat(32) }), intent: 'gmx:intent-1' }), refused('intent_reused'));
  // What it signed for an intent, for the trade service to read back; nothing for one it never signed.
  assert.deepEqual(await gmx.signedIntent({ subaccount: s.sub, intent: 'gmx:intent-1' }), { tx_hash: first.tx_hash, kind: 'open' });
  await assert.rejects(gmx.signedIntent({ subaccount: s.sub, intent: 'gmx:intent-2' }), refused('unknown_intent'));
  await assert.rejects(gmx.signedIntent({ subaccount: ethers.Wallet.createRandom().address.toLowerCase(), intent: 'gmx:intent-1' }), refused('unknown_intent'), 'only for its own key');
  // The database holds one per intent, whatever asks at the same moment.
  await assert.rejects(s.ledger.query(`INSERT INTO signer.gmx_signatures (subaccount, account, tx_hash, kind, tx, intent) VALUES ($1, $2, '0x00', 'open', '{}', 'gmx:intent-1')`, [s.sub, s.account]), /duplicate key/);
});

test('the same open under another intent, at the same nonce: refused, never a crash, and counted once', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  // Found by the property test below (seed 1727925097): the same transaction, asked for under a second intent, met the
  // opens' primary key and crashed the request instead of being refused.
  const s = await setup(t);
  await sendTerms(s);
  const ask = openReq(s, { intent: 'gmx:dup-1' });
  const first = await gmx.sign(ask);
  const { rows: [{ n: opens0 }] } = await s.ledger.query('SELECT count(*)::int AS n FROM signer.gmx_opens');
  await assert.rejects(gmx.sign({ ...ask, intent: 'gmx:dup-2' }), refused('already_signed'));
  const { rows: [{ n: opens1 }] } = await s.ledger.query('SELECT count(*)::int AS n FROM signer.gmx_opens');
  assert.equal(opens1, opens0, 'counted against the 24 hours once');
  await assert.rejects(gmx.signedIntent({ subaccount: s.sub, intent: 'gmx:dup-2' }), refused('unknown_intent'), 'nothing signed for the second intent');
  // The first intent still gets its own transaction.
  assert.equal((await gmx.sign(ask)).tx_hash, first.tx_hash);
});

test('#255 review: a retry waiting on the account\'s lock while the first signs its intent gets that transaction, never over_day_limit', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await sendTerms(s, { maxDayUsd: 500 }); // room for one $400 open a day, not two
  const ask = openReq(s, { intent: 'gmx:intent-race' });
  // The first held at the lock until the second has asked too: both miss the lookup before the lock.
  const real = s.ledger.withAccount;
  let calls = 0;
  let letGo;
  const gate = new Promise(r => { letGo = r; });
  s.ledger.withAccount = async (...a) => { if (++calls === 1) await gate; else letGo(); return real.apply(s.ledger, a); };
  let answers;
  try { answers = await Promise.all([gmx.sign(ask), gmx.sign(ask)]); } finally { s.ledger.withAccount = real; }
  assert.equal(calls, 2, 'both reached the lock');
  assert.equal(answers[0].tx_hash, answers[1].tx_hash, 'one transaction, both answered with it');
  assert.ok(answers.some(a => a.checks.some(c => c.check === 'intent' && c.signed_before)));
  const { rows: [{ n }] } = await s.ledger.query(`SELECT count(*)::int AS n FROM signer.gmx_signatures WHERE intent = 'gmx:intent-race'`);
  assert.equal(n, 1, 'signed once');
});

test('property: whatever is asked, only GMX orders paying the account, or a sweep to it, with that account\'s own key', { skip: !DB && 'set TEST_DATABASE_URL to run', timeout: 600000 }, async t => {
  const { gen } = require('./helpers/fuzz');
  const s = await setup(t);
  await sendTerms(s, { maxTradeUsd: 500, maxDayUsd: 900, maxLeverage: 5 });
  // A second account with its own key: no request mixing the two is signed.
  const user2 = ethers.Wallet.createRandom();
  const keyId2 = `gmx-sub-${crypto.randomBytes(16).toString('hex')}`;
  const s2 = { ...s, user: user2, account: user2.address.toLowerCase(), keyId: keyId2, sub: (await keystore.make({ venue: 'gmx', key_id: keyId2, account_id: '42' })).address };
  await sendTerms(s2, { maxTradeUsd: 500, maxDayUsd: 900, maxLeverage: 5 });
  s.positions = [{ market: ETH, is_long: true, collateral_token: C.ADDRESSES.usdc, size_usd: USD(300), increased_at: AT }];
  s.orders = [{ key: '0x' + 'ab'.repeat(32), ui_fee_receiver: AUTO_FEE, order_type: C.ORDER_TYPE.StopLossDecrease }, { key: '0x' + 'cd'.repeat(32), ui_fee_receiver: '0x' + '11'.repeat(20), order_type: C.ORDER_TYPE.LimitDecrease }];
  const { seed, runs, g } = gen();
  const opened = {};
  const stopTxs = []; // stop-losses signed (either account's), each creating its account's order 0xab…
  const tally = { signed: {}, refused: {} };
  const KINDS = ['open', 'close', 'stop', 'cancel', 'sweep'];
  // runs cases, and more (up to four times as many) until each kind has been signed.
  for (let i = 0; i < runs || (!KINDS.every(k => tally.signed[k] > 0) && i < runs * 4); i++) {
    const [own, other] = g.bool() ? [s, s2] : [s2, s];
    const kind = g.odd(() => g.pick(['open', 'open', 'close', 'stop', 'cancel', 'sweep']), ['transfer', 'approve', 'withdraw', 'multicall', '', 'OPEN']);
    const px = f => String((PX * BigInt(Math.round(f * 10000))) / 10000n);
    const body = {
      open: () => ({ market: g.odd(() => g.pick([ETH, BTC])), is_long: g.odd(() => g.bool()), size_usd: g.odd(() => String(g.pick([50, 200, 400, 499, 520, 900, 5000]))),
        collateral_usdc: g.odd(() => String(USDC(g.pick([5, 50, 100, 200])))), acceptable_price: g.odd(() => px(g.pick([1, 1.002, 0.998, 1.004, 1.02, 0.98, 1.5]))), execution_fee: g.odd(() => String(g.pick([FEE, FEE * 10n, FEE * 1000n]))) }),
      close: () => ({ market: g.odd(() => g.pick([ETH, BTC])), is_long: g.odd(() => g.bool(0.8)), size_usd: g.odd(() => String(g.pick([100, 300, 301, 1000]))), acceptable_price: g.odd(() => px(g.pick([0.997, 1.003, 0.9, 1.1]))), execution_fee: String(FEE), position_increased_at: g.odd(() => AT, [AT + 1, 0, 'x']) }),
      // The acceptable price is picked from the trigger (1-2% past it on a long's losing side, or wrong: above it, or
      // over 3% past it), so a valid stop comes up often enough that every seed signs one.
      stop: () => {
        const at = g.pick([0.95, 0.98, 1.05, 0.5, 0]);
        return { market: g.odd(() => g.pick([ETH, BTC])), is_long: g.odd(() => g.bool(0.8)), size_usd: g.odd(() => String(g.pick([100, 300, 400]))), trigger_price: g.odd(() => px(at)), acceptable_price: g.odd(() => px(at * g.pick([0.99, 0.98, 1.01, 0.96]))), execution_fee: String(FEE), position_increased_at: g.odd(() => AT, [AT + 1, 0, 'x']) };
      },
      cancel: () => ({ order_key: g.odd(() => g.pick(['0x' + 'ab'.repeat(32), '0x' + 'cd'.repeat(32), '0x' + 'ef'.repeat(32)])),
        order_tx: g.odd(() => (stopTxs.length ? g.pick(stopTxs) : '0x' + '00'.repeat(32)), ['0x' + '99'.repeat(32), undefined]) }),
      sweep: () => ({ value: g.odd(() => String(g.pick([1000n, s.balance / 2n, s.balance, s.balance * 2n]))), to: g.bool(0.2) ? ethers.Wallet.createRandom().address : undefined }),
    }[kind]?.() || { to: ethers.Wallet.createRandom().address, value: '1000' };
    const mix = g.bool(0.15);
    const req = {
      kind, account: mix && g.bool() ? other.account : own.account, subaccount: mix && g.bool() ? other.sub : own.sub, key_id: mix && g.bool() ? other.keyId : own.keyId,
      terms_issued_at: g.odd(() => own.termsAt, [own.termsAt - 1, 0]), purpose: 'fuzz', intent: g.odd(() => `fuzz:${seed}:${i}`, ['', 'not an intent!', undefined]), requested_at: new Date().toISOString(), [kind]: body,
      gas: { ...GAS, nonce: g.odd(() => 0, [1, 5, -1]), gas_limit: kind === 'sweep' ? 21000 : g.odd(() => GAS.gas_limit, [50_000_000]), max_fee_per_gas: g.odd(() => GAS.max_fee_per_gas, ['1000000000000']) },
    };
    const where = `seed ${seed}, case ${i}: ${JSON.stringify(req).slice(0, 300)}`;
    let r;
    try {
      r = await gmx.sign(req);
    } catch (err) {
      assert.ok(err instanceof gmx.SignRefused, `${where}: a crash, not a refusal: ${err.stack}`);
      tally.refused[err.code] = (tally.refused[err.code] || 0) + 1;
      continue;
    }
    tally.signed[kind] = (tally.signed[kind] || 0) + 1;
    if (kind === 'stop') { stopTxs.push(r.tx_hash); s.receipts[r.tx_hash] = createdReceipt(req.account, '0x' + 'ab'.repeat(32)); }
    const d = decode(rawOf(s, r));
    const who = [s, s2].find(x => x.sub.toLowerCase() === d.from);
    assert.ok(who, `${where}: signed by a key that isn't one of the accounts'`);
    assert.equal(req.account, who.account, `${where}: signed with one account's key for another account`);
    assert.equal(req.key_id, who.keyId, `${where}: signed under another key's name`);
    assert.equal(d.chainId, 42161);
    if (d.data === '0x') {
      assert.equal(d.to, who.account, `${where}: ETH sent to someone other than the account`);
      assert.equal(kind, 'sweep');
      continue;
    }
    assert.equal(d.to, S.SUBACCOUNT_ROUTER.toLowerCase(), `${where}: sent somewhere but GMX's SubaccountRouter`);
    if (d.fn === 'cancelOrder') { assert.equal(d.calls, undefined); assert.equal(kind, 'cancel'); continue; }
    assert.equal(d.fn, 'multicall', `${where}: ${d.fn}`);
    for (const c of d.calls.filter(c => ['sendWnt', 'sendTokens'].includes(c.name))) assert.equal(c.args[c.name === 'sendWnt' ? 0 : 1].toLowerCase(), C.ADDRESSES.orderVault, `${where}: funds sent elsewhere than GMX's order vault`);
    const create = d.calls.find(c => c.name === 'createOrder');
    assert.ok(create, where);
    const [acct, p] = create.args;
    assert.equal(acct.toLowerCase(), who.account);
    assert.equal(p.addresses.receiver.toLowerCase(), who.account, `${where}: pays someone other than the account`);
    assert.equal(p.addresses.cancellationReceiver.toLowerCase(), who.account);
    assert.equal(p.addresses.callbackContract, ethers.ZeroAddress, `${where}: a callback`);
    assert.equal(p.addresses.swapPath.length, 0, `${where}: a swap`);
    assert.equal(p.addresses.uiFeeReceiver.toLowerCase(), AUTO_FEE);
    assert.equal(p.numbers.callbackGasLimit, 0n);
    if (Number(p.orderType) === C.ORDER_TYPE.MarketIncrease) {
      assert.equal(kind, 'open');
      const size = Number(p.numbers.sizeDeltaUsd / 10n ** 24n) / 1e6;
      assert.ok(size <= 500 * 1.01, `${where}: an open of $${size}`);
      opened[who.account] = (opened[who.account] || 0) + size;
      assert.ok(opened[who.account] <= 900 * 1.01, `${where}: $${opened[who.account]} opened in 24 hours`);
      assert.ok(size <= (Number(p.numbers.initialCollateralDeltaAmount) / 1e6) * 5 * 1.01, `${where}: over 5x`);
    } else {
      assert.ok(['close', 'stop'].includes(kind), `${where}: a ${kind} became order type ${p.orderType}`);
      assert.ok(p.numbers.sizeDeltaUsd <= USD(300), `${where}: closes more than the position`);
    }
  }
  for (const k of KINDS) assert.ok(tally.signed[k] > 0, `seed ${seed}: no ${k} signed: ${JSON.stringify(tally)}`);
  t.diagnostic(`seed ${seed}: ${JSON.stringify(tally)}`);
});

test('#265 review 4: with the automatic fee receiver set to the manual one, nothing is signed: the user\'s own orders can\'t be told from automatic ones', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const env = require('../src/config/env');
  const s = await setup(t);
  await sendTerms(s);
  const key = '0x' + 'ab'.repeat(32);
  s.positions = [{ market: ETH, is_long: true, collateral_token: C.ADDRESSES.usdc, size_usd: USD(250), increased_at: AT }];
  const stopTx = (await gmx.sign(base(s, 'stop', { market: ETH, is_long: true, size_usd: '250', trigger_price: String((PX * 95n) / 100n), acceptable_price: String((PX * 95n * 99n) / 10000n), execution_fee: String(FEE), position_increased_at: AT }))).tx_hash;
  s.receipts[stopTx] = createdReceipt(s.account, key);
  s.orders = [{ key, ui_fee_receiver: AUTO_FEE, order_type: C.ORDER_TYPE.StopLossDecrease }];
  const was = env.gmxUiFeeReceiver;
  env.gmxUiFeeReceiver = AUTO_FEE;
  t.after(() => { env.gmxUiFeeReceiver = was; });
  const cancel = () => base(s, 'cancel', { order_key: key, order_tx: stopTx }, { gas: { gas_limit: 1_000_000 } });
  const stop = () => base(s, 'stop', { market: ETH, is_long: true, size_usd: '250', trigger_price: String((PX * 95n) / 100n), acceptable_price: String((PX * 95n * 99n) / 10000n), execution_fee: String(FEE), position_increased_at: AT });
  await assert.rejects(gmx.sign(stop()), refused('not_enabled'), 'no new automatic order');
  // The cancel of one of its own stop-losses needs no receiver to tell it's automatic: its creation shows that, so a
  // stop-loss placed before is still cancelled (#265 review 7).
  assert.equal(decode(rawOf(s, await gmx.sign(cancel()))).fn, 'cancelOrder');
});

test('#265 review 5: a cancel is signed only for an order one of this service\'s own stop-losses for that key and account created', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await sendTerms(s);
  const key = '0x' + 'ab'.repeat(32);
  const mine = '0x' + 'cd'.repeat(32);
  s.positions = [{ market: ETH, is_long: true, collateral_token: C.ADDRESSES.usdc, size_usd: USD(250), increased_at: AT }];
  const stopTx = (await gmx.sign(base(s, 'stop', { market: ETH, is_long: true, size_usd: '250', trigger_price: String((PX * 95n) / 100n), acceptable_price: String((PX * 95n * 99n) / 10000n), execution_fee: String(FEE), position_increased_at: AT }))).tx_hash;
  s.receipts[stopTx] = createdReceipt(s.account, mine);
  // The user's own stop-loss, placed on another site naming the automatic receiver: GMX holds it as automatic-looking.
  const userTx = '0x' + '77'.repeat(32);
  s.receipts[userTx] = createdReceipt(s.account, key);
  s.orders = [{ key, ui_fee_receiver: AUTO_FEE, order_type: C.ORDER_TYPE.StopLossDecrease }, { key: mine, ui_fee_receiver: AUTO_FEE, order_type: C.ORDER_TYPE.StopLossDecrease }];
  const cancel = (order_key, order_tx) => base(s, 'cancel', { order_key, order_tx }, { gas: { gas_limit: 1_000_000 } });
  await assert.rejects(gmx.sign(cancel(key)), refused('bad_request'), 'a cancel names the transaction that created the order');
  await assert.rejects(gmx.sign(cancel(key, userTx)), refused('no_order'), 'the user\'s transaction is no stop-loss this service signed');
  await assert.rejects(gmx.sign(cancel(key, stopTx)), refused('no_order'), 'its own stop-loss didn\'t create that order');
  s.receipts[stopTx] = createdReceipt(s.account, mine, '0x0');
  await assert.rejects(gmx.sign(cancel(mine, stopTx)), refused('no_order'), 'a stop-loss refused onchain created nothing');
  s.receipts[stopTx] = createdReceipt('0x' + '12'.repeat(20), mine);
  await assert.rejects(gmx.sign(cancel(mine, stopTx)), refused('no_order'), 'an order of another account');
  s.receipts[stopTx] = createdReceipt(s.account, mine);
  assert.equal(decode(rawOf(s, await gmx.sign(cancel(mine, stopTx)))).fn, 'cancelOrder');
});

test('#265 review 6: a replacement key cancels its predecessor\'s stop-loss for the account; with no receipt served, the transaction\'s block shows it', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await sendTerms(s);
  const key = '0x' + 'ab'.repeat(32);
  s.positions = [{ market: ETH, is_long: true, collateral_token: C.ADDRESSES.usdc, size_usd: USD(250), increased_at: AT }];
  const stopTx = (await gmx.sign(base(s, 'stop', { market: ETH, is_long: true, size_usd: '250', trigger_price: String((PX * 95n) / 100n), acceptable_price: String((PX * 95n * 99n) / 10000n), execution_fee: String(FEE), position_increased_at: AT }))).tx_hash;
  s.orders = [{ key, ui_fee_receiver: AUTO_FEE, order_type: C.ORDER_TYPE.StopLossDecrease }];
  // The grant replaced: a new key for the same account, its own terms.
  s.keyId = `gmx-sub-${crypto.randomBytes(16).toString('hex')}`;
  s.sub = (await keystore.make({ venue: 'gmx', key_id: s.keyId, account_id: '41' })).address;
  await sendTerms(s);
  const cancel = () => base(s, 'cancel', { order_key: key, order_tx: stopTx }, { gas: { gas_limit: 1_000_000 } });
  // No receipt served, and the transaction not seen mined: asked again later, never refused for good.
  await assert.rejects(gmx.sign(cancel()), refused('gmx_unreadable'));
  // Mined: its block's OrderCreated log, in that transaction, shows the order.
  s.txs[stopTx] = { hash: stopTx, blockNumber: '0x64' };
  s.logs.push({ ...createdReceipt(s.account, '0x' + 'cd'.repeat(32)).logs[0], blockNumber: '0x64', transactionHash: stopTx });
  await assert.rejects(gmx.sign(cancel()), refused('no_order'), 'a log of another order');
  s.logs.push({ ...createdReceipt(s.account, key).logs[0], blockNumber: '0x64', transactionHash: '0x' + '55'.repeat(32) });
  await assert.rejects(gmx.sign(cancel()), refused('no_order'), 'that order, made by another transaction');
  s.logs.push({ ...createdReceipt(s.account, key).logs[0], blockNumber: '0x64', transactionHash: stopTx });
  const c = decode(rawOf(s, await gmx.sign(cancel())));
  assert.equal(c.fn, 'cancelOrder');
  assert.equal(c.from, s.sub.toLowerCase(), 'signed by the new key');
});

test('#265 review 7: the cancel of its own stop-loss naming an automatic receiver set before is signed; an order not a stop-loss is not', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  await sendTerms(s);
  const key = '0x' + 'ab'.repeat(32);
  s.positions = [{ market: ETH, is_long: true, collateral_token: C.ADDRESSES.usdc, size_usd: USD(250), increased_at: AT }];
  const stopTx = (await gmx.sign(base(s, 'stop', { market: ETH, is_long: true, size_usd: '250', trigger_price: String((PX * 95n) / 100n), acceptable_price: String((PX * 95n * 99n) / 10000n), execution_fee: String(FEE), position_increased_at: AT }))).tx_hash;
  s.receipts[stopTx] = createdReceipt(s.account, key);
  const cancel = () => base(s, 'cancel', { order_key: key, order_tx: stopTx }, { gas: { gas_limit: 1_000_000 } });
  // GMX_AUTO_UI_FEE_RECEIVER changed since it was placed: the order names the one before.
  s.orders = [{ key, ui_fee_receiver: '0x' + '5e'.repeat(20), order_type: C.ORDER_TYPE.StopLossDecrease }];
  assert.equal(decode(rawOf(s, await gmx.sign(cancel()))).fn, 'cancelOrder');
  s.orders = [{ key, ui_fee_receiver: AUTO_FEE, order_type: C.ORDER_TYPE.MarketDecrease }];
  await assert.rejects(gmx.sign(cancel()), refused('no_order'), 'not a stop-loss');
});
