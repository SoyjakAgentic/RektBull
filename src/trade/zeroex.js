/**
 * 0x Swap API (v2, AllowanceHolder), ported from soyjak-agentic's swapRules.js.
 *
 * The 1% fee is taken by 0x inside the swap, in the base asset (swapFeeToken),
 * and paid to the fee wallet. If 0x refuses the fee but not the trade, the
 * trade goes ahead without it, as in Soyjak: an exit must never wait on
 * RektBull's own setup.
 */
const axios = require('axios');
const env = require('../config/env');
const logger = require('../config/logger');
const { track } = require('../providers/usage');

const URL = 'https://api.0x.org';

class TradeBlocked extends Error {
  constructor(message) { super(message); this.status = 422; this.isTradeBlocked = true; }
}

// Tests replace this to avoid the network.
let transport = async (path, params, timeout = 15000) => {
  if (!env.zeroExApiKey) throw new TradeBlocked('Trading needs a 0x API key: set ZEROEX_API_KEY (0x has a free plan).');
  return track('0x', async () => (await axios.get(`${URL}${path}`, {
    params, headers: { '0x-api-key': env.zeroExApiKey, '0x-version': 'v2' }, timeout,
  })).data);
};
const setTransport = fn => { const was = transport; transport = fn; return was; };

// 0x's plan allows about 5 requests a second, counted in one-second windows (docs.0x.org, "Rate Limits"): a "too many
// requests" answer is asked again, at most RETRIES times, after the wait 0x names (at most 2 seconds) or a second, so a
// moment's burst doesn't hold up a sale's price check for the minute until its next attempt (#238). Any other error,
// and RektBull's own daily allowance (ProviderLimitError), isn't asked again.
const RETRIES = 2;
let sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const setSleep = fn => { const was = sleep; sleep = fn; return was; };
const waitMs = err => {
  const s = Number(err.response?.headers?.['retry-after']);
  return Number.isFinite(s) && s > 0 ? Math.min(2000, s * 1000) : 1000;
};
async function send(path, params, timeout) {
  for (let i = 0; ; i++) {
    try {
      return await transport(path, params, timeout);
    } catch (err) {
      if (err.response?.status !== 429 || i >= RETRIES) throw err;
      await sleep(waitMs(err));
    }
  }
}

const feeParams = fee => (fee ? { swapFeeBps: fee.bps, swapFeeRecipient: fee.recipient, swapFeeToken: fee.token } : {});

async function withFee(path, params, fee, timeout) {
  if (!fee) return { data: await send(path, params, timeout), fee: null };
  try {
    return { data: await send(path, { ...params, ...feeParams(fee) }, timeout), fee };
  } catch (err) {
    if (err.response?.status !== 400) throw err;
    logger.warn('0x refused the swap fee; quoting without it', { detail: JSON.stringify(err.response.data || {}).slice(0, 300) });
    return { data: await send(path, params, timeout), fee: null };
  }
}

/**
 * A quote: { sellAmount, buyAmount, minBuyAmount, taxBps, fee, feeAmount, transaction, allowanceSpender, raw }.
 * indicative: a price only (no wallet, no transaction), for previews and sell-back checks.
 * recipient: who receives what's bought, when not the taker (DEX Budgets: the user's hold, the contract the taker).
 * timeoutMs: how long one ask waits (15 seconds by default; the checks service's reference price for a pool trade waits
 * less, so a sale's fallback still fits in the trade service's 30 seconds when 0x hangs, #238 review).
 */
async function quote({ chainId, sellToken, buyToken, sellAmount, taker, recipient, slippageBps, fee, indicative = false, fundedInBatch = false, timeoutMs, settlers }) {
  const { data: q, fee: appliedFee } = await withFee(`/swap/allowance-holder/${indicative ? 'price' : 'quote'}`, {
    chainId, sellToken, buyToken, sellAmount: String(sellAmount), slippageBps, ...(taker ? { taker } : {}), ...(recipient ? { recipient } : {}),
  }, fee, timeoutMs);
  if (q.liquidityAvailable === false || !q.buyAmount || (!indicative && !q.transaction)) throw new TradeBlocked('0x found no liquidity for this trade.');
  // fundedInBatch: the wallet receives what it sells here earlier in the same batch (a curve sale), so 0x can't see it yet.
  if (!indicative && !fundedInBatch && q.issues?.balance) throw new TradeBlocked(`Your wallet holds ${q.issues.balance.actual} of the ${q.issues.balance.expected} (smallest units) this trade needs.`);
  if (!indicative && !fundedInBatch && q.issues?.simulationIncomplete) throw new TradeBlocked('0x could not simulate this trade, so it may fail or the token may not be sellable.');
  // A quote the wallet will sign: its transaction is read back and must be exactly this trade (TD-1).
  // `settlers`: a caller's own read of 0x's registry (the checks service reads it on its chain's provider, testnets too).
  if (!indicative) await checkSwap(q, { chainId, sellToken, buyToken, sellAmount: BigInt(sellAmount), recipient: recipient || taker, slippageBps, settlers });
  const meta = q.tokenMetadata || {};
  const taxBps = Math.max(
    Number(meta.buyToken?.buyTaxBps || 0), Number(meta.buyToken?.sellTaxBps || 0),
    Number(meta.sellToken?.buyTaxBps || 0), Number(meta.sellToken?.sellTaxBps || 0),
  );
  const out = {
    sellAmount: BigInt(sellAmount), // what RektBull asked to sell (a firm quote naming another amount is refused above)
    buyAmount: BigInt(q.buyAmount),
    minBuyAmount: BigInt(q.minBuyAmount || q.buyAmount),
    taxBps,
    fee: appliedFee,
    transaction: q.transaction || null,
    allowanceSpender: q.issues?.allowance?.spender || null,
    raw: q,
  };
  out.feeAmount = feeAmount(appliedFee, { sellToken, sellAmount: out.sellAmount, buyAmount: out.buyAmount, reported: q.fees?.integratorFee?.amount });
  return out;
}

const { ethers } = require('ethers');
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const ALLOWANCE_HOLDER = '0x0000000000001ff3684f28c67538d4d072c22734'; // the same on every chain RektBull trades on (trade/chains.js)
// 0x's Settler registry (its Deployer, the same address on every chain; dexBudgetParams.js) and the feature for
// AllowanceHolder trades: its current Settler (ownerOf) and the one before it (prev), which 0x's API keeps quoting
// for a while after a move, as the browser's guard accepts (public/guard.js, confirmSettlers).
const REGISTRY = '0x00000000000004533fe15556b1e086bb1a72ceae';
const SETTLER_FEATURE = 2;
const AH = new ethers.Interface(['function exec(address operator, address token, uint256 amount, address target, bytes data) payable returns (bytes)']);
const SETTLER = new ethers.Interface(['function execute((address recipient, address buyToken, uint256 minAmountOut) slippage, bytes[] actions, bytes32 zid) payable returns (bool)']);
const REGISTRY_ABI = new ethers.Interface(['function ownerOf(uint256) view returns (address)', 'function prev(uint128) view returns (address)']);
const lower = a => String(a || '').toLowerCase();

/** The Settlers 0x's registry names now for AllowanceHolder trades on `chainId` (read onchain, briefly cached). */
let settlersOf = async chainId => {
  const { TRADE_CHAINS } = require('./chains');
  const name = Object.keys(TRADE_CHAINS).find(k => TRADE_CHAINS[k].chainId === Number(chainId));
  if (!name) throw new TradeBlocked(`RektBull doesn't trade through 0x on chain ${chainId}.`);
  const { cached } = require('../lib/cache');
  const { evmRpc } = require('../providers/rpc');
  return cached(`0x:settlers:${chainId}`, 60, async () => {
    const read = fn => evmRpc(name, 'eth_call', [{ to: REGISTRY, data: REGISTRY_ABI.encodeFunctionData(fn, [SETTLER_FEATURE]) }, 'latest'])
      .then(r => lower(REGISTRY_ABI.decodeFunctionResult(fn, r)[0])).catch(() => null);
    const named = (await Promise.all([read('ownerOf'), read('prev')])).filter(a => a && a !== lower(ethers.ZeroAddress));
    if (!named.length) throw new TradeBlocked('RektBull couldn\'t read 0x\'s registry to confirm its Settler, so this trade isn\'t prepared. Try again in a moment.');
    return named;
  });
};
const setSettlers = fn => { const was = settlersOf; settlersOf = fn; return was; };

/**
 * A firm quote's transaction, read back (TD-1): AllowanceHolder's exec, lending exactly this trade's amount of the
 * token sold to the Settler 0x's registry names, and calling that Settler, whose execute pays `recipient` the token
 * bought, at least the quote's minimum, itself no lower than the slippage the user set allows. It sends native coin
 * only on a sale of it, and then exactly the amount sold (how 0x names the native coin in exec isn't documented, so on
 * a native sale exec's token and amount aren't read: AllowanceHolder lends no token then, and the value goes only to
 * the confirmed Settler). Anything else is refused: the wallet is never asked to sign 0x's answer unread.
 */
async function checkSwap(q, { chainId, sellToken, buyToken, sellAmount, recipient, slippageBps, settlers: readSettlers }) {
  const no = why => { throw new TradeBlocked(`0x's quote ${why}: not using it.`); };
  if (q.sellAmount !== undefined && BigInt(q.sellAmount) !== sellAmount) no(`sells ${q.sellAmount}, not the ${sellAmount} asked for`);
  const t = q.transaction;
  if (lower(t.to) !== ALLOWANCE_HOLDER) no(`is a transaction to ${t.to}, not 0x's AllowanceHolder`);
  const native = lower(sellToken) === NATIVE;
  const value = BigInt(t.value || 0);
  if (native ? value !== sellAmount : value !== 0n) no(native ? `sends ${value} of the native coin for a sale of ${sellAmount}` : 'sends native coin with a trade that doesn\'t sell it');
  let e;
  try { e = AH.decodeFunctionData('exec', t.data); } catch { no('isn\'t a call to AllowanceHolder\'s exec'); }
  const operator = lower(e.operator);
  if (operator !== lower(e.target)) no('lends the tokens to one contract and calls another');
  if (!native && (lower(e.token) !== lower(sellToken) || BigInt(e.amount) !== sellAmount)) no('spends another token or amount than this trade');
  const settlers = (await (readSettlers || settlersOf)(chainId)).map(lower);
  if (!settlers.includes(operator)) no(`goes through ${operator}, which 0x's registry doesn't name as its Settler`);
  let d;
  try { d = SETTLER.decodeFunctionData('execute', e.data); } catch { no('isn\'t a swap through 0x\'s Settler'); }
  const [to, bought, minOut] = [lower(d.slippage.recipient), lower(d.slippage.buyToken), BigInt(d.slippage.minAmountOut)];
  if (to !== lower(recipient)) no(`pays ${to}, not the wallet it's for (${lower(recipient)})`);
  if (bought !== lower(buyToken)) no(`buys ${bought}, not the token asked for`);
  const shown = BigInt(q.minBuyAmount || q.buyAmount);
  const least = BigInt(q.buyAmount) * BigInt(10_000 - Number(slippageBps || 0)) / 10_000n;
  if (shown < least) no(`accepts as little as ${shown}, under the ${Number(slippageBps || 0) / 100}% slippage you set`);
  if (minOut === 0n || minOut < shown) no(`accepts as little as ${minOut}, less than the ${shown} shown`);
}

/** The fee in the fee token's smallest units: what 0x reports, else worked out from the side it's on. */
function feeAmount(fee, { sellToken, sellAmount, buyAmount, reported }) {
  if (!fee) return 0n;
  if (reported !== undefined && reported !== null && /^\d+$/.test(String(reported))) return BigInt(reported);
  const bps = BigInt(fee.bps);
  return String(fee.token).toLowerCase() === String(sellToken).toLowerCase()
    ? sellAmount * bps / 10000n
    : buyAmount * bps / (10000n - bps);
}

module.exports = { quote, feeAmount, setTransport, setSleep, setSettlers, TradeBlocked, RETRIES };
