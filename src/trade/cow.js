/**
 * CoW Swap (docs/COWSWAP.md): a swap the user signs as an order, settled by CoW Protocol's solvers in a batch auction.
 * The user's wallet signs a message, not a transaction: no gas to pay (the network cost comes out of what's sold), and
 * the order can't be sandwiched, because solvers compete to fill it at the best price and settle it in one transaction.
 *
 * RektBull's part:
 *   - the same checks as the Trade card's swap before a buy (trade/rules.js prepare: the token check, the bundle
 *     check, the per-trade amount, taxes, selling straight back); a sale skips them, as everywhere;
 *   - the order it hands the wallet: sell exactly this, to the user's own wallet only (receiver = the signed-in
 *     wallet, never from the request), for at least the quote less RektBull's fee and the user's slippage, valid for
 *     COW_ORDER_VALID_SECONDS; signed for CoW's GPv2Settlement, the one contract the wallet ever approves is CoW's
 *     vault relayer, for exactly the amount sold;
 *   - RektBull's fee: a CoW partner fee in the order's appData, at the Trade desk's rate (SWAP_FEE_BPS, at most CoW's
 *     1% cap) to SWAP_FEE_WALLET_EVM. CoW takes it at settlement, only if the order fills, and pays it out weekly in
 *     WETH on Ethereum, keeping CoW DAO's share (COW_DAO_SHARE_BPS). Since the payout is on Ethereum, the fee wallet
 *     must be able to receive there (trade/feeWallet.js): until it is, buys wait and sales carry no fee.
 *   - placing it: the signature must recover to the signed-in wallet, and the uid CoW answers must be this order's.
 * RektBull holds nothing and signs nothing. Cancelling is a second signature (CoW's OrderCancellations), and is
 * never blocked.
 */
const crypto = require('crypto');
const { ethers } = require('ethers');
const db = require('../config/db');
const env = require('../config/env');
const logger = require('../config/logger');
const rpc = require('../providers/rpc');
const cow = require('../providers/cow');
const { cached } = require('../lib/cache');
const { TRADE_CHAINS, NATIVE } = require('./chains');
const { basePrice } = require('../providers/prices');
const { TradeBlocked } = require('./zeroex');

// The Trade desk's chains that CoW's order book serves (its API names them by these slugs; checked 1 December 2026).
const CHAINS = {
  ethereum: 'mainnet',
  base: 'base',
  arbitrum: 'arbitrum_one',
  bsc: 'bnb',
  polygon: 'polygon',
  avalanche: 'avalanche',
  robinhood: 'robinhood',
};
// CoW Explorer's path for each (its urlAlias in cowswap's chainInfo.ts; Ethereum has none).
const EXPLORER = { ethereum: '', base: 'base/', arbitrum: 'arb1/', bsc: 'bnb/', polygon: 'pol/', avalanche: 'avax/', robinhood: 'robinhood/' };
// CoW Protocol's contracts, at the same addresses on every chain it's deployed to (docs.cow.fi, "Core contracts").
const SETTLEMENT = '0x9008d19f58aabd9ed0d60971565aa8510560ab41';
const VAULT_RELAYER = '0xc92e8bdf79f0507f65a392b0ab4667716bfe0110';
const APP_DATA_VERSION = '1.16.0';
const MAX_PARTNER_FEE_BPS = 100; // CoW's cap on a volume partner fee
const QUOTE_TTL_MS = 3 * 60 * 1000; // a quote not signed within 3 minutes is quoted again
const MIN_LEFT_SECONDS = 60; // an order is placed only with at least this long still to run

const ORDER_TYPES = {
  Order: [
    { name: 'sellToken', type: 'address' }, { name: 'buyToken', type: 'address' }, { name: 'receiver', type: 'address' },
    { name: 'sellAmount', type: 'uint256' }, { name: 'buyAmount', type: 'uint256' }, { name: 'validTo', type: 'uint32' },
    { name: 'appData', type: 'bytes32' }, { name: 'feeAmount', type: 'uint256' }, { name: 'kind', type: 'string' },
    { name: 'partiallyFillable', type: 'bool' }, { name: 'sellTokenBalance', type: 'string' }, { name: 'buyTokenBalance', type: 'string' },
  ],
};
const CANCEL_TYPES = { OrderCancellations: [{ name: 'orderUids', type: 'bytes[]' }] };
const DOMAIN_TYPE = [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }];
const ERC20 = new ethers.Interface([
  'function approve(address,uint256) returns (bool)', 'function allowance(address,address) view returns (uint256)',
  'function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)', 'function symbol() view returns (string)',
]);

const refuse = msg => new TradeBlocked(msg);
const lower = a => String(a || '').toLowerCase();
const notFound = () => Object.assign(new Error('order not found'), { status: 404 });
const domain = chain => ({ name: 'Gnosis Protocol', version: 'v2', chainId: TRADE_CHAINS[chain].chainId, verifyingContract: SETTLEMENT });
const fmt = (v, d) => (v === null || v === undefined ? null : ethers.formatUnits(BigInt(v), Number(d)));
const round2 = n => Math.round(n * 100) / 100;

/** JSON with its keys sorted at every level: the appData hash is keccak256 of exactly this string. */
function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

/** The order's appData: RektBull's app code, a market order, the slippage, and the partner fee when one is carried. */
function appData({ feeBps, recipient, slippageBps }) {
  const metadata = { orderClass: { orderClass: 'market' }, quote: { slippageBips: slippageBps } };
  if (feeBps > 0) metadata.partnerFee = { volumeBps: feeBps, recipient };
  const json = stableStringify({ appCode: env.cowAppCode, metadata, version: APP_DATA_VERSION });
  return { json, hash: ethers.keccak256(ethers.toUtf8Bytes(json)) };
}

/**
 * The amounts to sign from CoW's quote (as CoW's own SDK computes them). The quote's buyAmount is after the network
 * cost and CoW's protocol fee but before the partner fee, which CoW takes from the bought token at settlement; so the
 * signed minimum leaves room for it, then for the slippage. The signed feeAmount is 0: the network cost is in the price.
 */
function amounts(quote, { feeBps, slippageBps, protocolFeeBps = 0 }) {
  const sell = BigInt(quote.sellAmount) + BigInt(quote.feeAmount || 0);
  const buy = BigInt(quote.buyAmount);
  const pf = BigInt(Math.max(0, Math.round(Number(protocolFeeBps) * 100))); // in hundredths of a basis point
  const beforeFees = pf > 0n ? buy * 1000000n / (1000000n - pf) : buy;
  const partnerFee = beforeFees * BigInt(feeBps) / 10000n;
  const afterFee = buy - partnerFee;
  const minBuy = afterFee * BigInt(10000 - slippageBps) / 10000n;
  return { sell, buy, partnerFee, afterFee, minBuy, networkCost: BigInt(quote.feeAmount || 0) };
}

/**
 * RektBull's part of the partner fee, in dollars (CoW DAO keeps its share). CoW takes the fee on what's bought: for a
 * buy, that's what was paid in less CoW's network cost (final review, FR-A6); for a sale, `valueUsd` is already what's
 * bought.
 */
function feeUsdFor(side, valueUsd, a, feeBps) {
  const v = side === 'buy' && a.sell > 0n ? valueUsd * Number(a.sell - a.networkCost) / Number(a.sell) : valueUsd;
  return v * feeBps / 10000 * (10000 - env.cowDaoShareBps) / 10000;
}

/**
 * CoW's price against 0x's for the same trade (Trade desk audit, TD-7): the minimum the user signs comes from CoW's
 * quote, so a quote far below the market would be signed as the order's limit. Compared before slippage and net of
 * CoW's network cost (0x's price leaves the gas to the wallet): for a buy, what's left after RektBull's fee against
 * 0x's firm quote (its fee taken too); for a sale, before the fee, against 0x's price with no fee. More than
 * COW_MAX_PRICE_GAP_BPS (3%) below is refused, pointing to the Trade card's swap. A sale 0x can't price still goes
 * (a way out is never blocked by an outage), and the check says why it couldn't run.
 */
async function priceCheck({ side, chain, sellToken, buyToken, sellAmount, slippageBps, a, zeroexBuy }) {
  let ref = zeroexBuy;
  let why = null;
  if (side === 'sell') {
    ref = await require('./zeroex').quote({ chainId: chain.chainId, sellToken, buyToken, sellAmount, slippageBps, indicative: true })
      .then(z => z.buyAmount, err => { why = err.isTradeBlocked ? err.message : `0x didn't answer (${err.message})`; return null; });
  }
  if (!(ref > 0n)) {
    if (side === 'buy') throw refuse('RektBull couldn\'t compare CoW\'s price with 0x\'s for this buy, so it isn\'t prepared: try again, or use the Trade card\'s swap.');
    return { check: 'price', ok: false, detail: `CoW's price couldn't be compared with 0x's (${why}); the signed minimum is CoW's quote less your ${slippageBps / 100}% slippage`, source: '0x price' };
  }
  const got = side === 'buy' ? a.afterFee : a.buy;
  const net = a.sell - a.networkCost;
  const scaled = net > 0n ? got * a.sell / net : 0n; // what CoW gives, with its network cost put back
  const floor = ref * BigInt(10000 - env.cowMaxPriceGapBps) / 10000n;
  const gapBps = Number((ref - scaled) * 10000n / ref);
  if (scaled < floor) throw refuse(`CoW's quote is ${(gapBps / 100).toFixed(2)}% below 0x's price for the same trade (more than the ${env.cowMaxPriceGapBps / 100}% allowed): not using it. Try again, or use the Trade card's swap.`);
  return { check: 'price', ok: true, detail: gapBps > 0 ? `CoW's price is within ${(gapBps / 100).toFixed(2)}% of 0x's for the same trade (at most ${env.cowMaxPriceGapBps / 100}%), before its network cost` : 'CoW\'s price is at or above 0x\'s for the same trade, before its network cost', source: side === 'buy' ? '0x quote' : '0x price' };
}

/** CoW's quote, checked against what was asked: anything else is refused before the wallet sees it. */
function checkQuote(r, x) {
  const q = r?.quote;
  if (!q) throw refuse('CoW answered without a quote.');
  if (lower(q.sellToken) !== x.sellToken || lower(q.buyToken) !== x.buyToken) throw refuse('CoW quoted different tokens: not using it.');
  if (lower(q.receiver) !== x.wallet) throw refuse(`CoW's quote pays ${q.receiver}, not your own wallet: not using it.`);
  if (q.kind !== 'sell' || q.partiallyFillable || (q.sellTokenBalance || 'erc20') !== 'erc20' || (q.buyTokenBalance || 'erc20') !== 'erc20') throw refuse('CoW quoted a different kind of order: not using it.');
  if (BigInt(q.sellAmount) + BigInt(q.feeAmount || 0) !== x.sellAmount) throw refuse('CoW quoted a different amount: not using it.');
  if (q.appDataHash && lower(q.appDataHash) !== lower(x.appDataHash)) throw refuse('CoW\'s quote carries different appData (RektBull\'s fee): not using it.');
  if (!(BigInt(q.buyAmount) > 0n)) throw refuse('CoW\'s quote gives nothing for this amount.');
  if (BigInt(q.feeAmount || 0) >= x.sellAmount) throw refuse('The network cost is more than this trade: try a larger amount.');
}

async function erc20(chain, token, fn, args = []) {
  const r = await rpc.evmRpc(chain, 'eth_call', [{ to: token, data: ERC20.encodeFunctionData(fn, args) }, 'latest']);
  return ERC20.decodeFunctionResult(fn, r)[0];
}

/** A token's decimals and symbol, read from the chain (kept a day). */
async function meta(chain, token) {
  const base = Object.entries(TRADE_CHAINS[chain].bases).find(([, b]) => b.address === token);
  if (base) return { decimals: base[1].decimals, symbol: base[0] };
  return cached(`cow:meta:${chain}:${token}`, 86400, async () => {
    const decimals = Number(await erc20(chain, token, 'decimals'));
    const symbol = await erc20(chain, token, 'symbol').then(s => String(s).slice(0, 24), () => null);
    return { decimals, symbol };
  });
}

/** CoW's contracts have code on this chain (read once an hour): a chain where they don't is refused. */
async function contractsLive(chain) {
  return cached(`cow:contracts:${chain}`, 3600, async () => {
    const codes = await Promise.all([SETTLEMENT, VAULT_RELAYER].map(a => rpc.evmRpc(chain, 'eth_getCode', [a, 'latest'])));
    return codes.every(c => String(c || '0x').length > 2);
  });
}

/* ── The quote ────────────────────────────────────────────────────────── */

/**
 * Checks the trade, asks CoW for a price, and returns the order for the user's wallet to sign (EIP-712), with the
 * approval it needs first, if any. `input`: { chain, side, token, base, amount_usd (buy), sell_fraction (sell),
 * acknowledge_risks }.
 */
async function quote(account, input = {}) {
  if (!env.tradingEnabled) throw refuse('Trading is switched off (TRADING_ENABLED).');
  const chainName = lower(input.chain);
  const slug = CHAINS[chainName];
  if (!slug) throw refuse(`CoW Swap is available on: ${Object.keys(CHAINS).map(c => TRADE_CHAINS[c].label).join(', ')}.`);
  const chain = TRADE_CHAINS[chainName];
  const wallet = lower(account.wallet);
  if (!/^0x[0-9a-f]{40}$/.test(wallet)) throw refuse('This needs an EVM wallet linked to your account.');
  const side = lower(input.side);
  if (!['buy', 'sell'].includes(side)) throw refuse('side must be "buy" or "sell".');
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(input.token || ''))) throw refuse('token must be a contract address.');
  const token = lower(input.token);
  const baseKey = String(input.base || chain.defaultBase).toUpperCase();
  const base = chain.bases[baseKey];
  if (!base) throw refuse(`base must be one of: ${Object.keys(chain.bases).join(', ')}.`);
  if (token === base.address) throw refuse('That is the base asset itself; name the token to buy or sell.');
  if (side === 'buy' && base.address === NATIVE) {
    const wrapped = Object.keys(chain.bases).find(k => k === `W${baseKey}`);
    throw refuse(`A CoW order sells a token your wallet approves, so pay with ${wrapped || 'a token'} rather than ${baseKey}.`);
  }

  const rules = require('./rules');
  const settings = await rules.settingsFor(account.id);
  const slippageBps = settings.slippage_bps;
  // RektBull's fee is paid out on Ethereum (CoW pays partner fees there, in WETH), so the fee wallet must be able to
  // receive there. A buy waits until it can; a sale goes through without the fee, since a way out is never blocked.
  const fw = await require('./feeWallet').status('ethereum');
  if (!fw.ready && side === 'buy') throw refuse(`${fw.detail.replace(/ethereum/g, 'Ethereum')}, and CoW pays RektBull's fee there, so CoW buys are paused until it is. Sales still work.`);
  const feeBps = fw.ready && fw.kind !== 'none' ? Math.min(env.swapFeeBps, MAX_PARTNER_FEE_BPS) : 0;
  const price = await basePrice(base);

  let checks;
  let sellAmount;
  let valueUsd;
  let zeroexBuy = null;
  if (side === 'buy') {
    // Every check the Trade card's swap runs (they quote through 0x): a token that fails them isn't bought here either.
    const plan = await rules.prepare({ accountId: account.id, wallet, chain: chainName, side, token, base: baseKey, amountUsd: input.amount_usd, acknowledgeRisks: rules.riskIdsOf(input.acknowledge_risks) });
    if (plan.route) throw refuse('This token is still on its launchpad\'s bonding curve, which CoW doesn\'t trade: use the Trade card\'s swap.');
    if (plan.quote.taxBps > 0) throw refuse(`This token charges a ${plan.quote.taxBps / 100}% tax on transfers, which CoW's settlement can't fill: use the Trade card's swap.`);
    checks = plan.checks.filter(c => c.check !== 'tax').concat({ check: 'tax', ok: true, detail: 'no transfer tax (CoW can\'t fill taxed tokens)', source: '0x quote' });
    sellAmount = plan.quote.sellAmount;
    // 0x's firm quote for this same buy, held to the same fee terms as CoW's: RektBull's fee taken (by 0x, or, where 0x
    // refused it, taken off here as CoW's partner fee takes it), so the gap compared is price alone.
    zeroexBuy = plan.quote.fee ? plan.quote.buyAmount : plan.quote.buyAmount * BigInt(10000 - feeBps) / 10000n;
    valueUsd = Number(input.amount_usd);
  } else {
    const fraction = Number(input.sell_fraction ?? 1);
    if (!(fraction > 0 && fraction <= 1)) throw refuse('sell_fraction must be above 0 and at most 1 (1 sells everything).');
    const balance = await erc20(chainName, token, 'balanceOf', [wallet]);
    if (balance === 0n) throw refuse('Your wallet holds none of this token.');
    sellAmount = balance * BigInt(Math.round(fraction * 10000)) / 10000n;
    if (sellAmount === 0n) throw refuse('That fraction of your holding rounds to nothing.');
    checks = [{ check: 'sell', ok: true, detail: 'Sells skip the buy checks: a sale is how you get out.' }];
  }

  const sellToken = side === 'buy' ? base.address : token;
  const buyToken = side === 'buy' ? token : base.address; // the native coin is CoW's 0xeeee… too
  const [sellMeta, buyMeta, live, held, allowance] = await Promise.all([
    meta(chainName, sellToken), meta(chainName, buyToken), contractsLive(chainName),
    erc20(chainName, sellToken, 'balanceOf', [wallet]),
    erc20(chainName, sellToken, 'allowance', [wallet, VAULT_RELAYER]),
  ]);
  if (!live) throw refuse(`CoW's contracts aren't on ${chain.label}.`);
  if (held < sellAmount) throw refuse(`Your wallet holds ${ethers.formatUnits(held, sellMeta.decimals)} ${sellMeta.symbol || 'of it'}, less than the ${ethers.formatUnits(sellAmount, sellMeta.decimals)} this sells.`);
  checks.push({ check: 'contracts', ok: true, detail: `signed for CoW's settlement contract ${SETTLEMENT}; the approval is only to CoW's vault relayer ${VAULT_RELAYER}`, source: 'docs.cow.fi core contracts, code read over RPC' });

  const ad = appData({ feeBps, recipient: env.swapFeeWalletEvm, slippageBps });
  let r;
  try {
    r = await cow.quote(CHAINS[chainName], {
      sellToken, buyToken, from: wallet, receiver: wallet, kind: 'sell', sellAmountBeforeFee: sellAmount.toString(),
      appData: ad.json, appDataHash: ad.hash, signingScheme: 'eip712', priceQuality: 'verified', validFor: env.cowOrderValidSeconds,
    });
  } catch (err) {
    if (!err.isCowError) throw err;
    if (err.errorType === 'NoLiquidity') throw refuse('CoW\'s solvers found no route for this trade: try the Trade card\'s swap.');
    throw refuse(`CoW couldn't quote this: ${err.message}`);
  }
  const x = { sellToken, buyToken, wallet, sellAmount, appDataHash: ad.hash };
  checkQuote(r, x);
  const a = amounts(r.quote, { feeBps, slippageBps, protocolFeeBps: r.protocolFeeBps });
  if (a.minBuy <= 0n) throw refuse('After the network cost and fees, this gives nothing: try a larger amount.');
  checks.push(await priceCheck({ side, chain, sellToken, buyToken, sellAmount, slippageBps, a, zeroexBuy }));
  checks.push({ check: 'receiver', ok: true, detail: `what you buy goes to your own wallet ${wallet}`, source: 'CoW quote, checked by RektBull' });
  checks.push({ check: 'fee', ok: true, detail: feeBps ? `RektBull's fee: a ${feeBps / 100}% CoW partner fee, taken only if the order fills` : `no RektBull fee on this order (${fw.detail})`, source: 'the order\'s appData' });
  if (r.verified === false) checks.push({ check: 'simulation', ok: true, detail: 'CoW couldn\'t simulate this quote with your wallet (it does when the approval is already there); the signed minimum still holds', source: 'CoW quote' });
  else checks.push({ check: 'simulation', ok: true, detail: 'CoW simulated this quote with your wallet', source: 'CoW quote' });

  if (side === 'sell') valueUsd = Number(ethers.formatUnits(a.afterFee, buyMeta.decimals)) * price;
  const feeUsd = feeUsdFor(side, valueUsd, a, feeBps);
  const validTo = Number(r.quote.validTo);
  const now = Math.floor(Date.now() / 1000);
  if (!(validTo > now + MIN_LEFT_SECONDS && validTo <= now + env.cowOrderValidSeconds + 120)) throw refuse('CoW\'s quote has an unexpected expiry: not using it.');
  const order = {
    sellToken, buyToken, receiver: wallet, sellAmount: a.sell.toString(), buyAmount: a.minBuy.toString(), validTo,
    appData: ad.hash, feeAmount: '0', kind: 'sell', partiallyFillable: false, sellTokenBalance: 'erc20', buyTokenBalance: 'erc20',
  };

  const { rows } = await db.query(
    `INSERT INTO cow_orders (id, account_id, chain, side, token, base, wallet, sell_token, buy_token, sell_amount, quoted_buy_amount, min_buy_amount,
       sell_decimals, buy_decimals, sell_symbol, buy_symbol, value_usd, network_cost, fee_bps, fee_usd, slippage_bps, app_data, app_data_hash, quote_id, order_data, checks, valid_to)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26, to_timestamp($27)) RETURNING *`,
    [crypto.randomUUID(), account.id, chainName, side, token, baseKey, wallet, sellToken, buyToken, a.sell.toString(), a.buy.toString(), a.minBuy.toString(),
      sellMeta.decimals, buyMeta.decimals, sellMeta.symbol, buyMeta.symbol, round2(valueUsd), a.networkCost.toString(), feeBps, Math.round(feeUsd * 10000) / 10000,
      slippageBps, ad.json, ad.hash, Number.isSafeInteger(r.id) ? r.id : null, JSON.stringify(order), JSON.stringify(checks), validTo],
  );
  const row = rows[0];
  const calls = [];
  if (allowance < a.sell) {
    // Exactly what this order sells, to CoW's vault relayer only. A token holding a smaller approval is reset to 0
    // first (some, like Ethereum's USDT, refuse to change one approval straight to another).
    if (allowance > 0n) calls.push({ to: sellToken, data: ERC20.encodeFunctionData('approve', [VAULT_RELAYER, 0n]), value: '0x0', label: 'Reset the old approval' });
    calls.push({ to: sellToken, data: ERC20.encodeFunctionData('approve', [VAULT_RELAYER, a.sell]), value: '0x0', label: `Approve exactly ${ethers.formatUnits(a.sell, sellMeta.decimals)} ${sellMeta.symbol || ''} for CoW`.trim() });
  }
  return {
    ...present(row),
    typed_data: typedData(row),
    app_data: row.app_data, // the appData document whose hash the order signs: the signing guard reads it (GD-5)
    approval: calls.length ? { chain_id: ethers.toQuantity(chain.chainId), atomic: false, calls } : null,
    expected_buy_formatted: ethers.formatUnits(a.afterFee, buyMeta.decimals),
    fees: {
      rektbull: { bps: feeBps, amount: fmt(a.partnerFee, buyMeta.decimals), symbol: buyMeta.symbol, usd: round2(valueUsd * feeBps / 10000), how: feeBps ? 'a CoW partner fee, taken by CoW at settlement only if the order fills' : null },
      network: { amount: fmt(a.networkCost, sellMeta.decimals), symbol: sellMeta.symbol, usd: round2(side === 'buy' ? Number(ethers.formatUnits(a.networkCost, sellMeta.decimals)) * price : valueUsd * Number(a.networkCost) / Number(a.sell)), how: 'CoW\'s estimate of the gas its solvers pay, taken from what you sell: there is no gas for your wallet to pay' },
      protocol_bps: Number(r.protocolFeeBps || 0),
    },
    quote_valid_seconds: QUOTE_TTL_MS / 1000,
  };
}

/** What the wallet signs (eth_signTypedData_v4's JSON: EIP712Domain included). */
function typedData(row) {
  return { domain: domain(row.chain), types: { EIP712Domain: DOMAIN_TYPE, ...ORDER_TYPES }, primaryType: 'Order', message: row.order_data };
}

/* ── Placing, following and cancelling ───────────────────────────────── */

function present(row) {
  const c = TRADE_CHAINS[row.chain];
  return {
    id: row.id, chain: row.chain, chain_id: c.chainId, side: row.side, token: row.token, base: row.base, wallet: row.wallet,
    status: row.status, status_detail: row.status_detail,
    sell_token: row.sell_token, buy_token: row.buy_token, sell_symbol: row.sell_symbol, buy_symbol: row.buy_symbol,
    sell_amount: String(row.sell_amount), min_buy_amount: String(row.min_buy_amount), quoted_buy_amount: String(row.quoted_buy_amount),
    sell_formatted: fmt(row.sell_amount, row.sell_decimals), min_buy_formatted: fmt(row.min_buy_amount, row.buy_decimals),
    executed_buy_formatted: row.executed_buy === null ? null : fmt(row.executed_buy, row.buy_decimals),
    value_usd: Number(row.value_usd), fee_bps: row.fee_bps, slippage_bps: row.slippage_bps,
    valid_to: row.valid_to, uid: row.uid, explorer_url: row.uid ? `https://explorer.cow.fi/${EXPLORER[row.chain]}orders/${row.uid}` : null,
    tx_hash: row.tx_hash, tx_url: row.tx_hash ? c.explorerTx(row.tx_hash) : null,
    checks: row.checks, created_at: row.created_at, placed_at: row.placed_at, finished_at: row.finished_at,
  };
}

async function load(account, id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) throw notFound();
  const { rows } = await db.query('SELECT * FROM cow_orders WHERE id = $1 AND account_id = $2', [id, account.id]);
  if (!rows.length) throw notFound();
  return rows[0];
}

/** The order's uid as CoW computes it: its EIP-712 digest, the owner, and validTo. */
function uidOf(row) {
  const digest = ethers.TypedDataEncoder.hash(domain(row.chain), ORDER_TYPES, row.order_data);
  return ethers.solidityPacked(['bytes32', 'address', 'uint32'], [digest, row.wallet, row.order_data.validTo]).toLowerCase();
}

/** Places the order the wallet signed: only with a signature from the signed-in wallet, for this order exactly. */
async function place(account, id, signature) {
  const row = await load(account, id);
  if (row.status !== 'quoted') throw Object.assign(new Error(`this order is ${row.status}`), { status: 409 });
  if (lower(account.wallet) !== row.wallet) throw Object.assign(new Error('This order was quoted for another wallet.'), { status: 409 });
  const expire = async msg => {
    await db.query(`UPDATE cow_orders SET status = 'expired', status_detail = $2, finished_at = now() WHERE id = $1 AND status = 'quoted'`, [id, msg]);
    throw Object.assign(new Error(msg), { status: 409, code: 'quote_expired' });
  };
  if (Date.now() - new Date(row.created_at).getTime() > QUOTE_TTL_MS) await expire('This quote is over 3 minutes old: get a new one.');
  if (new Date(row.valid_to).getTime() - Date.now() < MIN_LEFT_SECONDS * 1000) await expire('This order is about to expire: get a new quote.');
  if (!/^0x[0-9a-fA-F]{130}$/.test(String(signature || ''))) throw Object.assign(new Error('signature must be the wallet\'s 65-byte signature'), { status: 400 });
  let signer;
  try { signer = lower(ethers.verifyTypedData(domain(row.chain), ORDER_TYPES, row.order_data, signature)); } catch { signer = null; }
  if (signer !== row.wallet) {
    throw refuse(`That signature isn't from your wallet ${row.wallet}. CoW orders need a signature from an ordinary wallet (a smart-contract wallet such as a Safe can use the Trade card's swap).`);
  }
  let uid;
  try {
    uid = await cow.postOrder(CHAINS[row.chain], {
      ...row.order_data, appData: row.app_data, appDataHash: row.app_data_hash, signingScheme: 'eip712', signature, from: row.wallet,
      ...(row.quote_id ? { quoteId: Number(row.quote_id) } : {}),
    });
  } catch (err) {
    if (!err.isCowError) throw err;
    const why = {
      InsufficientAllowance: 'CoW doesn\'t see the approval yet: wait for it to confirm, then sign again',
      InsufficientBalance: 'your wallet doesn\'t hold enough to sell',
      QuoteNotFound: 'the quote expired at CoW: get a new one',
    }[err.errorType] || err.message;
    await db.query(`UPDATE cow_orders SET status_detail = $2 WHERE id = $1`, [id, `CoW refused the order: ${why}`]);
    throw refuse(`CoW refused the order: ${why}.`);
  }
  uid = lower(typeof uid === 'string' ? uid : uid?.uid);
  if (uid !== uidOf(row)) {
    logger.error('CoW answered another order uid', { id, uid });
    throw refuse('CoW answered with a different order than the one you signed: stopped here. Cancel it on explorer.cow.fi if it shows.');
  }
  const { rows } = await db.query(
    `UPDATE cow_orders SET status = 'open', uid = $2, placed_at = now(), status_detail = 'waiting for a solver' WHERE id = $1 AND status = 'quoted' RETURNING *`, [id, uid],
  );
  if (!rows.length) throw Object.assign(new Error('this order changed while it was being placed'), { status: 409 });
  return present(rows[0]);
}

/** What the wallet signs to cancel an open order (CoW's OrderCancellations). Never refused while it's open. */
async function cancelData(account, id) {
  const row = await load(account, id);
  if (row.status !== 'open') throw Object.assign(new Error(`this order is ${row.status}`), { status: 409 });
  return { typed_data: { domain: domain(row.chain), types: { EIP712Domain: DOMAIN_TYPE, ...CANCEL_TYPES }, primaryType: 'OrderCancellations', message: { orderUids: [row.uid] } } };
}

async function cancel(account, id, signature) {
  const row = await load(account, id);
  if (row.status !== 'open') throw Object.assign(new Error(`this order is ${row.status}`), { status: 409 });
  let signer;
  try { signer = lower(ethers.verifyTypedData(domain(row.chain), CANCEL_TYPES, { orderUids: [row.uid] }, signature)); } catch { signer = null; }
  if (signer !== row.wallet) throw refuse(`That signature isn't from the order's wallet ${row.wallet}.`);
  try {
    await cow.cancel(CHAINS[row.chain], { orderUids: [row.uid], signature, signingScheme: 'eip712' });
  } catch (err) {
    if (!err.isCowError) throw err;
    throw refuse(`CoW couldn't cancel it: ${err.message}. If it was just filled, it's shown here shortly.`);
  }
  await db.query(`UPDATE cow_orders SET checked_at = NULL WHERE id = $1`, [id]);
  return present(await refresh({ ...row, checked_at: null }));
}

/** An open order's status at CoW (at most every 10 seconds). A fill counts the fee, earns its Points, and moves the position. */
async function refresh(row) {
  if (row.status !== 'open') return row;
  if (row.checked_at && Date.now() - new Date(row.checked_at).getTime() < 10_000) return row;
  const slug = CHAINS[row.chain];
  let o;
  try { o = await cow.order(slug, row.uid); } catch (err) {
    await db.query(`UPDATE cow_orders SET checked_at = now(), status_detail = $2 WHERE id = $1 AND status = 'open'`, [row.id, `couldn't read its status (${err.message})`]);
    return row;
  }
  const done = { fulfilled: 'filled', cancelled: 'cancelled', expired: 'expired' }[o.status];
  if (!done) {
    const { rows } = await db.query(`UPDATE cow_orders SET checked_at = now(), status_detail = 'waiting for a solver' WHERE id = $1 AND status = 'open' RETURNING *`, [row.id]);
    return rows[0] || row;
  }
  let txHash = null;
  if (done === 'filled') txHash = await cow.trades(slug, row.uid).then(t => lower((Array.isArray(t) ? t : []).at(-1)?.txHash) || null, () => null);
  const sold = BigInt(o.executedSellAmount || 0);
  const got = BigInt(o.executedBuyAmount || 0);
  const detail = { filled: 'filled by CoW\'s solvers', cancelled: 'cancelled', expired: 'expired before a solver filled it: nothing was sold' }[done];
  const now = await db.tx(async c => {
    const { rows } = await c.query(
      `UPDATE cow_orders SET status = $2, status_detail = $3, executed_sell = $4, executed_buy = $5, tx_hash = $6, checked_at = now(), finished_at = now()
       WHERE id = $1 AND status = 'open' RETURNING *`,
      [row.id, done, detail, sold.toString(), got.toString(), txHash],
    );
    if (!rows.length || done !== 'filled' || got === 0n) return rows[0];
    // The Trade desk's positions: a buy adds what arrived, at what it cost; a sale shrinks the position.
    await require('./positions').adjust(c, { accountId: row.account_id, chain: row.chain, token: row.token, side: row.side, amount: row.side === 'buy' ? got : sold, costUsd: Number(row.value_usd) });
    return rows[0];
  });
  if (now?.status === 'filled' && Number(now.fee_usd) > 0) {
    await require('../rewards/points').safeCredit({ accountId: now.account_id, source: 'cow_swap', ref: now.id, feeUsd: Number(now.fee_usd) });
  }
  return now || row;
}

async function get(account, id) {
  return present(await refresh(await load(account, id)));
}

async function list(account) {
  await db.query(`UPDATE cow_orders SET status = 'expired', finished_at = now() WHERE account_id = $1 AND status = 'quoted' AND created_at < now() - interval '10 minutes'`, [account.id]);
  const { rows } = await db.query(`SELECT * FROM cow_orders WHERE account_id = $1 AND (status <> 'expired' OR uid IS NOT NULL) ORDER BY created_at DESC LIMIT 30`, [account.id]);
  return Promise.all(rows.map(r => refresh(r).then(present)));
}

/** Open orders: their status from CoW, checked by the worker a few at a time. */
async function refreshOpen(limit = 20) {
  const { rows } = await db.query(`SELECT * FROM cow_orders WHERE status = 'open' ORDER BY checked_at NULLS FIRST LIMIT $1`, [limit]);
  for (const r of rows) await refresh(r).catch(err => logger.warn('CoW order status check failed', { id: r.id, error: err.message }));
  return rows.length;
}

/** The card's settings: the chains, their bases, and the fee. */
function config() {
  return {
    chains: Object.fromEntries(Object.keys(CHAINS).map(k => [k, { label: TRADE_CHAINS[k].label, chain_id: TRADE_CHAINS[k].chainId, bases: Object.keys(TRADE_CHAINS[k].bases), default_base: TRADE_CHAINS[k].defaultBase }])),
    fee_bps: Math.min(env.swapFeeBps, MAX_PARTNER_FEE_BPS), order_valid_seconds: env.cowOrderValidSeconds, vault_relayer: VAULT_RELAYER, settlement: SETTLEMENT,
  };
}

module.exports = { priceCheck,
  quote, place, cancelData, cancel, get, list, refresh, refreshOpen, config, present,
  appData, amounts, feeUsdFor, checkQuote, stableStringify, uidOf, typedData,
  CHAINS, SETTLEMENT, VAULT_RELAYER, ORDER_TYPES, CANCEL_TYPES, QUOTE_TTL_MS, APP_DATA_VERSION, MAX_PARTNER_FEE_BPS,
};
