/**
 * CoW Swap (trade/cow.js): the signed order checked against a real CoW order (its uid and signature, saved from CoW's
 * order book on 1 December 2026), the appData and RektBull's partner fee against a real CoW quote, every way a quote
 * is refused, and, with a database, the whole flow: quote, approval, signature, placing, the fill with its position,
 * fee and Points, a sale without the fee while the fee wallet can't receive on Ethereum, and cancelling.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const FEE_WALLET = '0x999999cf1046e68e36e1aa2e0e07105eddd1f08e';
const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { JWT_SECRET: 'test-secret', SWAP_FEE_WALLET_EVM: FEE_WALLET, SWAP_FEE_BPS: '100', TRADING_ENABLED: 'true', COW_DAO_SHARE_BPS: '2500', DATABASE_URL: DB || '' });
const { ethers } = require('ethers');
const cow = require('../src/trade/cow');
const cowApi = require('../src/providers/cow');
const rpc = require('../src/providers/rpc');
const rules = require('../src/trade/rules');

const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'cow', `${name}.json`), 'utf8'));
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const WETH_BASE = '0x4200000000000000000000000000000000000006';
const TOKEN = '0x' + 'ab'.repeat(20);
// 0x's quote for the same buy as the saved CoW quote (100 USDC for WETH): CoW's, after its fees, is about 0.3% under it.
const ZX_BUY = 59000000000000000n;
const orderOf = o => ({
  sellToken: o.sellToken, buyToken: o.buyToken, receiver: o.receiver, sellAmount: o.sellAmount, buyAmount: o.buyAmount, validTo: o.validTo,
  appData: o.appData, feeAmount: o.feeAmount, kind: o.kind, partiallyFillable: o.partiallyFillable, sellTokenBalance: o.sellTokenBalance, buyTokenBalance: o.buyTokenBalance,
});
const refused = (fn, re) => assert.throws(fn, err => err.isTradeBlocked && re.test(err.message), `expected a refusal matching ${re}`);

test('the signed order: a real CoW order\'s uid and signature come out the same (EIP-712, GPv2Settlement on Base)', () => {
  const o = fixture('order_fulfilled_base');
  const row = { chain: 'base', wallet: o.owner, order_data: orderOf(o) };
  assert.strictEqual(cow.uidOf(row), o.uid, 'the uid is the order\'s digest, its owner and validTo');
  const signer = ethers.verifyTypedData(cow.typedData(row).domain, cow.ORDER_TYPES, row.order_data, o.signature);
  assert.strictEqual(signer.toLowerCase(), o.owner);
  assert.strictEqual(ethers.keccak256(ethers.toUtf8Bytes(o.fullAppData)), o.appData, 'appData is keccak256 of the JSON string');
  assert.strictEqual(o.settlementContract, cow.SETTLEMENT);
});

test('appData: RektBull\'s partner fee, as CoW\'s own quote echoed it back (same string, same hash)', () => {
  const q = fixture('quote_base_usdc_weth');
  const ad = cow.appData({ feeBps: 100, recipient: FEE_WALLET, slippageBps: 100 });
  assert.strictEqual(ad.json, q.quote.appData);
  assert.strictEqual(ad.hash, q.quote.appDataHash);
  assert.deepStrictEqual(JSON.parse(ad.json).metadata.partnerFee, { volumeBps: 100, recipient: FEE_WALLET });
  assert.ok(!('partnerFee' in JSON.parse(cow.appData({ feeBps: 0, recipient: '', slippageBps: 50 }).json).metadata), 'no fee: no partnerFee at all');
  assert.strictEqual(cow.stableStringify({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: 'x' } }), '{"a":{"c":"x","d":[2,{"y":2,"z":1}]},"b":1}');
});

test('the amounts signed: everything quoted is sold (fee 0), and the minimum leaves room for the partner fee, then the slippage', () => {
  const q = fixture('quote_base_usdc_weth').quote;
  const a = cow.amounts(q, { feeBps: 100, slippageBps: 100, protocolFeeBps: '2' });
  assert.strictEqual(a.sell, 100000000n, 'sellAmount + feeAmount: the 100 USDC asked');
  assert.strictEqual(a.networkCost, 2771n);
  // The partner fee is 1% of the amount before CoW's 0.02% protocol fee.
  assert.strictEqual(a.partnerFee, 59417758484107390n * 1000000n / 999800n / 100n);
  assert.strictEqual(a.afterFee, 59417758484107390n - a.partnerFee);
  assert.strictEqual(a.minBuy, a.afterFee * 9900n / 10000n);
  const none = cow.amounts(q, { feeBps: 0, slippageBps: 50 });
  assert.strictEqual(none.partnerFee, 0n);
  assert.strictEqual(none.minBuy, 59417758484107390n * 9950n / 10000n);
});

test('a quote is refused when it pays anyone else, changes the tokens, the amount, the kind or the fee', () => {
  const fx = fixture('quote_base_usdc_weth');
  const U = fx.quote.receiver;
  const x = { sellToken: USDC_BASE, buyToken: WETH_BASE, wallet: U, sellAmount: 100000000n, appDataHash: fx.quote.appDataHash };
  const q = () => fixture('quote_base_usdc_weth');
  cow.checkQuote(q(), x); // the real one passes
  refused(() => { const j = q(); j.quote.receiver = '0x000000000000000000000000000000000000dead'; cow.checkQuote(j, x); }, /not your own wallet/);
  refused(() => { const j = q(); j.quote.buyToken = TOKEN; cow.checkQuote(j, x); }, /different tokens/);
  refused(() => { const j = q(); j.quote.sellAmount = '50000000'; cow.checkQuote(j, x); }, /different amount/);
  refused(() => { const j = q(); j.quote.kind = 'buy'; cow.checkQuote(j, x); }, /different kind/);
  refused(() => { const j = q(); j.quote.partiallyFillable = true; cow.checkQuote(j, x); }, /different kind/);
  refused(() => { const j = q(); j.quote.appDataHash = '0x' + '00'.repeat(32); cow.checkQuote(j, x); }, /RektBull's fee/);
  refused(() => { const j = q(); j.quote.buyAmount = '0'; cow.checkQuote(j, x); }, /gives nothing/);
  refused(() => cow.checkQuote({}, x), /without a quote/);
});

test('the whole flow: quote, approval, signature, placed, filled with its position, fee and Points; a sale; cancelling', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  const user = ethers.Wallet.createRandom();
  const other = ethers.Wallet.createRandom();
  const U = user.address.toLowerCase();
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING *', [U]);

  // The chain: balances, allowances and token details by call; contract code for CoW's contracts and the fee wallet.
  let feeWalletCode = { ethereum: '0x', base: '0x' };
  let allowance = 0n;
  const ERC20 = new ethers.Interface(['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)', 'function decimals() view returns (uint8)', 'function symbol() view returns (string)']);
  const realEvm = rpc.evmRpc;
  rpc.evmRpc = async (chain, method, params) => {
    if (method === 'eth_getCode') {
      const a = params[0].toLowerCase();
      if (a === cow.SETTLEMENT || a === cow.VAULT_RELAYER) return '0x6080604052';
      if (a === FEE_WALLET) return feeWalletCode[chain] || '0x';
      return '0x';
    }
    if (method === 'eth_call') {
      const { to, data } = params[0];
      const fn = ERC20.parseTransaction({ data }).name;
      if (fn === 'balanceOf') return ethers.toBeHex(to.toLowerCase() === TOKEN ? 5000n * 10n ** 18n : 1000n * 10n ** 6n, 32);
      if (fn === 'allowance') { assert.strictEqual(ERC20.decodeFunctionData('allowance', data)[1].toLowerCase(), cow.VAULT_RELAYER); return ethers.toBeHex(allowance, 32); }
      if (fn === 'decimals') return ethers.toBeHex(18n, 32);
      if (fn === 'symbol') return ERC20.encodeFunctionResult('symbol', ['RUG']);
    }
    throw new Error(`unexpected RPC ${method}`);
  };
  t.after(() => { rpc.evmRpc = realEvm; });
  const realPrepare = rules.prepare;
  let prepared = { checks: [{ check: 'token_risk', ok: true, detail: 'verdict low' }, { check: 'tax', ok: true, detail: '0%' }], quote: { sellAmount: 100000000n, buyAmount: ZX_BUY, taxBps: 0, fee: { pct: 1 } } };
  let askedAck = null;
  rules.prepare = async args => { assert.strictEqual(args.wallet, U); askedAck = args.acknowledgeRisks; if (prepared instanceof Error) throw prepared; return prepared; };
  t.after(() => { rules.prepare = realPrepare; });

  // CoW's order book: the real quote, for whatever was asked; placing answers the uid it computes.
  const calls = [];
  let status = 'open';
  let answerUid = null;
  cowApi.setTransport(async (method, p, { body, params } = {}) => {
    calls.push({ method, p, body, params });
    if (p.endsWith('/quote')) {
      const q = fixture('quote_base_usdc_weth');
      Object.assign(q.quote, { sellToken: body.sellToken, buyToken: body.buyToken, receiver: body.receiver, appData: body.appData, appDataHash: body.appDataHash,
        sellAmount: String(BigInt(body.sellAmountBeforeFee) - 2771n), validTo: Math.floor(Date.now() / 1000) + 1200 });
      q.from = body.from;
      return q;
    }
    if (method === 'POST' && p.endsWith('/orders')) return answerUid || cow.uidOf({ chain: 'base', wallet: body.from, order_data: { ...body, appData: body.appDataHash } });
    if (method === 'GET' && /\/orders\/0x/.test(p)) {
      return status === 'fulfilled'
        ? { status, executedSellAmount: '100000000', executedBuyAmount: '58900000000000000' }
        : { status, executedSellAmount: '0', executedBuyAmount: '0' };
    }
    if (p.endsWith('/trades')) return [{ txHash: '0x' + 'cd'.repeat(32) }];
    if (method === 'DELETE') { status = 'cancelled'; return 'Cancelled'; }
    throw new Error(`unexpected CoW call ${method} ${p}`);
  });
  const feeWallet = require('../src/trade/feeWallet');
  feeWallet.reset();

  // A buy: the Trade desk's checks, CoW's price, an order paying the user's own wallet, an exact approval to CoW's vault relayer.
  const q = await cow.quote(acct, { chain: 'base', side: 'buy', token: TOKEN, base: 'USDC', amount_usd: 100, receiver: '0x000000000000000000000000000000000000dead' });
  const sent = calls.find(c => c.p === '/base/api/v1/quote').body;
  assert.strictEqual(sent.receiver, U, 'the receiver is the signed-in wallet, never from the request');
  assert.strictEqual(sent.from, U);
  assert.strictEqual(sent.sellAmountBeforeFee, '100000000');
  assert.deepStrictEqual(JSON.parse(sent.appData).metadata.partnerFee, { volumeBps: 100, recipient: FEE_WALLET });
  assert.strictEqual(q.typed_data.message.receiver, U);
  assert.strictEqual(q.typed_data.message.feeAmount, '0');
  assert.strictEqual(q.typed_data.message.sellAmount, '100000000');
  assert.strictEqual(q.typed_data.message.appData, sent.appDataHash);
  assert.strictEqual(q.typed_data.domain.verifyingContract, cow.SETTLEMENT);
  assert.strictEqual(q.typed_data.domain.chainId, 8453);
  assert.strictEqual(q.approval.calls.length, 1);
  const approve = new ethers.Interface(['function approve(address,uint256)']).decodeFunctionData('approve', q.approval.calls[0].data);
  assert.strictEqual(approve[0].toLowerCase(), cow.VAULT_RELAYER);
  assert.strictEqual(approve[1], 100000000n, 'exactly the amount sold');
  assert.strictEqual(q.approval.calls[0].to, USDC_BASE);
  assert.strictEqual(q.fees.rektbull.bps, 100);
  assert.ok(q.checks.every(c => c.check !== 'tax' || /no transfer tax/.test(c.detail)));
  assert.ok(['receiver', 'fee', 'contracts', 'simulation', 'price'].every(k => q.checks.some(c => c.check === k)));
  assert.match(q.checks.find(c => c.check === 'price').detail, /within 0\.\d+% of 0x's/);

  // TD-7: CoW's price is held to 0x's for the same buy. A quote more than 3% below it is refused, not signed as the limit.
  prepared = { ...prepared, quote: { ...prepared.quote, buyAmount: ZX_BUY * 110n / 100n } };
  await assert.rejects(cow.quote(acct, { chain: 'base', side: 'buy', token: TOKEN, base: 'USDC', amount_usd: 100 }), /below 0x's price for the same trade/);
  // Risks are confirmed by id, as the Trade desk confirms them: a blanket yes is refused (#266 review).
  await assert.rejects(cow.quote(acct, { chain: 'base', side: 'buy', token: TOKEN, base: 'USDC', amount_usd: 100, acknowledge_risks: ['upgradeable', 'upgradeable'] }), /below 0x's price/);
  assert.deepStrictEqual(askedAck, ['upgradeable']);
  await assert.rejects(cow.quote(acct, { chain: 'base', side: 'buy', token: TOKEN, base: 'USDC', amount_usd: 100, acknowledge_risks: true }), e => e.status === 400 && /list of risk ids/.test(e.message));
  // Where 0x refused RektBull's fee, its quote is held to CoW's terms by taking the 1% off it: 3.3% above CoW's without
  // the fee is about 2.3% with it, inside the 3% allowed (compared fee-free, it would have been refused).
  prepared = { ...prepared, quote: { ...prepared.quote, buyAmount: ZX_BUY * 1033n / 1000n, fee: null } };
  assert.match((await cow.quote(acct, { chain: 'base', side: 'buy', token: TOKEN, base: 'USDC', amount_usd: 100 })).checks.find(c => c.check === 'price').detail, /within 2\.\d+% of 0x's/);
  prepared = { ...prepared, quote: { ...prepared.quote, fee: { pct: 1 } } };
  await assert.rejects(cow.quote(acct, { chain: 'base', side: 'buy', token: TOKEN, base: 'USDC', amount_usd: 100 }), /below 0x's price for the same trade/);
  prepared = { ...prepared, quote: { ...prepared.quote, buyAmount: undefined } };
  await assert.rejects(cow.quote(acct, { chain: 'base', side: 'buy', token: TOKEN, base: 'USDC', amount_usd: 100 }), /couldn't compare CoW's price/);
  prepared = { ...prepared, quote: { ...prepared.quote, buyAmount: ZX_BUY } };

  // An older smaller approval is reset to 0 first; enough already: no approval at all.
  allowance = 5n;
  const q2 = await cow.quote(acct, { chain: 'base', side: 'buy', token: TOKEN, base: 'USDC', amount_usd: 100 });
  assert.deepStrictEqual(q2.approval.calls.map(c => c.label.split(' ')[0]), ['Reset', 'Approve']);
  allowance = 10n ** 12n;
  assert.strictEqual((await cow.quote(acct, { chain: 'base', side: 'buy', token: TOKEN, base: 'USDC', amount_usd: 100 })).approval, null);

  // Refusals: another chain, paying with the native coin, a taxed token, a curve token, a failed check.
  await assert.rejects(cow.quote(acct, { chain: 'optimism', side: 'buy', token: TOKEN, base: 'USDC', amount_usd: 100 }), /CoW Swap is available on: Ethereum, Base/);
  await assert.rejects(cow.quote(acct, { chain: 'base', side: 'buy', token: TOKEN, base: 'ETH', amount_usd: 100 }), /pay with WETH rather than ETH/);
  prepared = { ...prepared, quote: { sellAmount: 100000000n, taxBps: 300 } };
  await assert.rejects(cow.quote(acct, { chain: 'base', side: 'buy', token: TOKEN, base: 'USDC', amount_usd: 100 }), /3% tax/);
  prepared = { ...prepared, route: { kind: 'virtuals' }, quote: { sellAmount: 100000000n, buyAmount: ZX_BUY, taxBps: 0 } };
  await assert.rejects(cow.quote(acct, { chain: 'base', side: 'buy', token: TOKEN, base: 'USDC', amount_usd: 100 }), /bonding curve/);
  const blockedErr = Object.assign(new Error('RektBull\'s token check found a critical risk: honeypot. Not buying.'), { isTradeBlocked: true });
  prepared = blockedErr;
  await assert.rejects(cow.quote(acct, { chain: 'base', side: 'buy', token: TOKEN, base: 'USDC', amount_usd: 100 }), /honeypot/);
  prepared = { checks: [], quote: { sellAmount: 100000000n, buyAmount: ZX_BUY, taxBps: 0 } };

  // Signing: someone else's signature is refused; the wallet's own places it, and CoW's uid must be this order's.
  await assert.rejects(cow.place(acct, q.id, await other.signTypedData(q.typed_data.domain, cow.ORDER_TYPES, q.typed_data.message)), /isn't from your wallet/);
  answerUid = '0x' + '11'.repeat(56);
  const sig = await user.signTypedData(q.typed_data.domain, cow.ORDER_TYPES, q.typed_data.message);
  await assert.rejects(cow.place(acct, q.id, sig), /different order than the one you signed/);
  answerUid = null;
  const placed = await cow.place(acct, q.id, sig);
  assert.strictEqual(placed.status, 'open');
  const posted = calls.filter(c => c.method === 'POST' && c.p === '/base/api/v1/orders').at(-1).body;
  assert.strictEqual(posted.signature, sig);
  assert.strictEqual(posted.signingScheme, 'eip712');
  assert.strictEqual(posted.appData, sent.appData, 'the full appData JSON goes with the order');
  assert.strictEqual(posted.receiver, U);
  assert.strictEqual(placed.uid, cow.uidOf({ chain: 'base', wallet: U, order_data: q.typed_data.message }));
  assert.match(placed.explorer_url, /^https:\/\/explorer\.cow\.fi\/base\/orders\/0x/);
  await assert.rejects(cow.place(acct, q.id, sig), /this order is open/);

  // Waiting, then filled: the position grows, the fee counts (1% less CoW DAO's 25%), and earns Points.
  assert.strictEqual(await cow.refreshOpen(), 1);
  assert.strictEqual((await cow.get(acct, q.id)).status, 'open');
  status = 'fulfilled';
  await db.query('UPDATE cow_orders SET checked_at = NULL');
  await cow.refreshOpen();
  const filled = await cow.get(acct, q.id);
  assert.strictEqual(filled.status, 'filled');
  assert.strictEqual(filled.tx_hash, '0x' + 'cd'.repeat(32));
  assert.strictEqual(filled.executed_buy_formatted, '0.0589');
  const { rows: [pos] } = await db.query('SELECT * FROM positions WHERE account_id = $1 AND chain = $2 AND token = $3', [acct.id, 'base', TOKEN]);
  assert.strictEqual(String(pos.amount_raw), '58900000000000000');
  assert.strictEqual(Number(pos.cost_usd), 100);
  const { rows: pts } = await db.query(`SELECT * FROM reward_points WHERE source = 'cow_swap' AND ref = $1`, [q.id]);
  assert.strictEqual(pts.length, 1);
  assert.strictEqual(Number(pts[0].fee_usd), 0.75);

  // A quote left too long isn't placed.
  const late = await cow.quote(acct, { chain: 'base', side: 'buy', token: TOKEN, base: 'USDC', amount_usd: 100 });
  await db.query(`UPDATE cow_orders SET created_at = now() - interval '4 minutes' WHERE id = $1`, [late.id]);
  await assert.rejects(cow.place(acct, late.id, await user.signTypedData(late.typed_data.domain, cow.ORDER_TYPES, late.typed_data.message)), /over 3 minutes old/);

  // The fee wallet becomes a Safe on Base but not on Ethereum, where CoW pays the fee: buys wait, a sale goes without the fee.
  feeWalletCode = { base: '0x6080604052' };
  feeWallet.reset();
  await assert.rejects(cow.quote(acct, { chain: 'base', side: 'buy', token: TOKEN, base: 'USDC', amount_usd: 100 }), /CoW buys are paused until it is. Sales still work/);
  status = 'open';
  // A sale's price is held to 0x's indicative price, with no fee (the saved CoW quote's amount, near enough).
  const zeroex = require('../src/trade/zeroex');
  let zxSale = 59500000000000000n;
  const zxAsked = [];
  const realZx = zeroex.setTransport(async (p, params) => {
    zxAsked.push({ p, params });
    if (zxSale instanceof Error) throw zxSale;
    return { liquidityAvailable: true, buyAmount: String(zxSale) };
  });
  t.after(() => zeroex.setTransport(realZx));
  const sale = await cow.quote(acct, { chain: 'base', side: 'sell', token: TOKEN, base: 'USDC', sell_fraction: 0.5 });
  assert.strictEqual(zxAsked.at(-1).p, '/swap/allowance-holder/price');
  assert.deepStrictEqual([zxAsked.at(-1).params.sellToken, zxAsked.at(-1).params.buyToken, zxAsked.at(-1).params.sellAmount], [TOKEN, USDC_BASE, String(2500n * 10n ** 18n)]);
  assert.strictEqual(sale.checks.find(c => c.check === 'price').ok, true);
  zxSale = 70000000000000000n; // 0x gives about 15% more: CoW's quote isn't signed as the limit
  await assert.rejects(cow.quote(acct, { chain: 'base', side: 'sell', token: TOKEN, base: 'USDC', sell_fraction: 0.5 }), /below 0x's price/);
  zxSale = new Error('0x is down'); // a way out isn't blocked by an outage: the sale goes, and says the check couldn't run
  const unchecked = await cow.quote(acct, { chain: 'base', side: 'sell', token: TOKEN, base: 'USDC', sell_fraction: 0.5 });
  assert.match(unchecked.checks.find(c => c.check === 'price').detail, /couldn't be compared with 0x's \(0x didn't answer \(0x is down\)\)/);
  assert.strictEqual(unchecked.checks.find(c => c.check === 'price').ok, false);
  zxSale = 59500000000000000n;
  const saleBody = calls.filter(c => c.p === '/base/api/v1/quote').at(-1).body;
  assert.strictEqual(saleBody.sellToken, TOKEN);
  assert.strictEqual(saleBody.buyToken, USDC_BASE);
  assert.strictEqual(saleBody.sellAmountBeforeFee, String(2500n * 10n ** 18n), 'half of the holding');
  assert.ok(!('partnerFee' in JSON.parse(saleBody.appData).metadata), 'no fee where it can\'t be received');
  assert.strictEqual(sale.fee_bps, 0);
  assert.ok(sale.checks.some(c => c.check === 'sell'));

  // Cancelling: a signature from the order's own wallet only, then CoW's status.
  const sold = await cow.place(acct, sale.id, await user.signTypedData(sale.typed_data.domain, cow.ORDER_TYPES, sale.typed_data.message));
  const c = await cow.cancelData(acct, sold.id);
  assert.deepStrictEqual(c.typed_data.message, { orderUids: [sold.uid] });
  const { EIP712Domain, ...cancelTypes } = c.typed_data.types;
  assert.ok(EIP712Domain);
  await assert.rejects(cow.cancel(acct, sold.id, await other.signTypedData(c.typed_data.domain, cancelTypes, c.typed_data.message)), /isn't from the order's wallet/);
  const cancelled = await cow.cancel(acct, sold.id, await user.signTypedData(c.typed_data.domain, cancelTypes, c.typed_data.message));
  assert.strictEqual(cancelled.status, 'cancelled');
  assert.deepStrictEqual(calls.find(x => x.method === 'DELETE').body, { orderUids: [sold.uid], signature: calls.find(x => x.method === 'DELETE').body.signature, signingScheme: 'eip712' });

  // The history: placed orders and live quotes, not expired quotes.
  const mine = await cow.list(acct);
  assert.deepStrictEqual(mine.map(o => o.status).sort(), ['cancelled', 'filled', 'quoted', 'quoted', 'quoted', 'quoted']);
});
