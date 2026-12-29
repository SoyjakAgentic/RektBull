/**
 * What RektBull reads from GMX's contracts on Arbitrum (docs/GMX.md), through providers/rpc (tracked per endpoint):
 * DataStore settings (gas limits for the execution fee, leverage limits, the UI fee rate), a wallet's positions and
 * open orders through GMX's Reader, its USDC and ETH balances and its USDC allowance for GMX's Router.
 * Read only: nothing here signs or sends.
 */
const { ethers } = require('ethers');
const rpc = require('../providers/rpc');
const C = require('./constants');
const { cached } = require('../lib/cache');

const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const MC = new ethers.Interface(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)']);

const call = async (to, iface, fn, args = [], tag = 'latest') => iface.decodeFunctionResult(fn, await rpc.evmRpc(C.CHAIN, 'eth_call', [{ to, data: iface.encodeFunctionData(fn, args) }, tag]));

/** DataStore.getUint for each key, in one call; a key that can't be read throws (nothing is guessed). */
async function uints(keys) {
  const data = MC.encodeFunctionData('aggregate3', [keys.map(k => ({ target: C.ADDRESSES.dataStore, allowFailure: false, callData: C.DATA_STORE.encodeFunctionData('getUint', [k]) }))]);
  const [results] = MC.decodeFunctionResult('aggregate3', await rpc.evmRpc(C.CHAIN, 'eth_call', [{ to: MULTICALL3, data }, 'latest']));
  return results.map(r => C.DATA_STORE.decodeFunctionResult('getUint', r.returnData)[0]);
}

/** The settings an order needs, read now: execution-fee gas limits, the smallest position and collateral, the UI fee. */
async function settings({ market = null, uiFeeReceiver = null } = {}) {
  const K = C.KEYS;
  const names = ['ESTIMATED_GAS_FEE_BASE_AMOUNT_V2_1', 'ESTIMATED_GAS_FEE_PER_ORACLE_PRICE', 'ESTIMATED_GAS_FEE_MULTIPLIER_FACTOR', 'INCREASE_ORDER_GAS_LIMIT', 'DECREASE_ORDER_GAS_LIMIT', 'SINGLE_SWAP_GAS_LIMIT', 'MIN_COLLATERAL_USD', 'MIN_POSITION_SIZE_USD', 'MAX_UI_FEE_FACTOR'];
  const keys = names.map(n => K[n]);
  if (market) keys.push(C.minCollateralFactorKey(market));
  if (uiFeeReceiver) keys.push(C.uiFeeFactorKey(uiFeeReceiver));
  const [values, gasPrice] = await Promise.all([uints(keys), rpc.evmRpc(C.CHAIN, 'eth_gasPrice', [])]);
  const out = Object.fromEntries(names.map((n, i) => [n, values[i]]));
  let i = names.length;
  if (market) out.MIN_COLLATERAL_FACTOR = values[i++];
  if (uiFeeReceiver) {
    const set = values[i++];
    // GMX caps the rate at MAX_UI_FEE_FACTOR when it fixes it into an order (FeeUtils.getUiFeeFactor).
    out.UI_FEE_FACTOR = set < out.MAX_UI_FEE_FACTOR ? set : out.MAX_UI_FEE_FACTOR;
  }
  out.gasPrice = BigInt(gasPrice);
  return out;
}

/** The wallet's USDC and ETH on Arbitrum and its USDC allowance for GMX's Router. */
async function wallet(owner) {
  const [[usdc], [allowance], eth] = await Promise.all([
    call(C.ADDRESSES.usdc, C.ERC20, 'balanceOf', [owner]),
    call(C.ADDRESSES.usdc, C.ERC20, 'allowance', [owner, C.ADDRESSES.router]),
    rpc.evmRpc(C.CHAIN, 'eth_getBalance', [owner, 'latest']),
  ]);
  return { usdc, allowance, eth: BigInt(eth) };
}

/** The wallet's WETH and its WETH allowance for GMX's Router (what GMX tops an automatic-trading key up from). */
async function weth(owner) {
  const [[balance], [allowance]] = await Promise.all([
    call(C.ADDRESSES.weth, C.ERC20, 'balanceOf', [owner]),
    call(C.ADDRESSES.weth, C.ERC20, 'allowance', [owner, C.ADDRESSES.router]),
  ]);
  return { balance, allowance };
}

/** The wallet's GMX positions, through GMX's Reader: now, or at `block` (a node that hasn't reached it throws). */
async function positions(owner, { block = null } = {}) {
  const [list] = await call(C.ADDRESSES.reader, C.READER, 'getAccountPositions', [C.ADDRESSES.dataStore, owner, 0, 100], block === null ? 'latest' : ethers.toQuantity(block));
  return list.map(shape);
}
const shape = p => ({
  account: p.addresses.account.toLowerCase(), market: p.addresses.market.toLowerCase(), collateral_token: p.addresses.collateralToken.toLowerCase(),
  is_long: p.flags.isLong, size_usd: p.numbers.sizeInUsd, size_tokens: p.numbers.sizeInTokens, collateral_amount: p.numbers.collateralAmount,
  increased_at: Number(p.numbers.increasedAtTime),
});

// Arbitrum's own block number (ArbSys, a precompile): inside a call, `block.number` is an estimate of Ethereum's.
const ARBSYS = '0x0000000000000000000000000000000000000064';
const ARB_SYS = new ethers.Interface(['function arbBlockNumber() view returns (uint256)']);

/**
 * Several accounts' positions at once (one Multicall3 call of GMX's Reader per 25 accounts, with the Arbitrum block it
 * read at): Map(account -> { positions, block }), where an account whose read failed is missing. A missing account is
 * unread, never "holds nothing". The block lets a reader tell an older state from a newer one (gmx/copy.compare): two
 * reads can reach nodes a block apart.
 */
async function positionsMany(owners) {
  const out = new Map();
  for (let i = 0; i < owners.length; i += 25) {
    const batch = owners.slice(i, i + 25);
    const data = MC.encodeFunctionData('aggregate3', [[
      { target: ARBSYS, allowFailure: false, callData: ARB_SYS.encodeFunctionData('arbBlockNumber') },
      ...batch.map(o => ({ target: C.ADDRESSES.reader, allowFailure: true, callData: C.READER.encodeFunctionData('getAccountPositions', [C.ADDRESSES.dataStore, o, 0, 100]) })),
    ]]);
    let results; let block;
    try {
      [results] = MC.decodeFunctionResult('aggregate3', await rpc.evmRpc(C.CHAIN, 'eth_call', [{ to: MULTICALL3, data }, 'latest']));
      block = Number(ARB_SYS.decodeFunctionResult('arbBlockNumber', results[0].returnData)[0]);
    } catch { continue; } // this batch unread: the next pass reads it again
    if (!(Number.isSafeInteger(block) && block > 0)) continue;
    batch.forEach((o, j) => {
      const r = results[j + 1];
      if (!r?.success) return;
      try {
        const [list] = C.READER.decodeFunctionResult('getAccountPositions', r.returnData);
        out.set(o.toLowerCase(), { positions: list.map(shape), block });
      } catch { /* unreadable answer: left unread */ }
    });
  }
  return out;
}

// GMX's EventEmitter logs an order's creation as EventLog2: [signature, "OrderCreated"'s hash, the order's key, the account].
const LOG_DATA = '(((string,address)[],(string,address[])[]),((string,uint256)[],(string,uint256[])[]),((string,int256)[],(string,int256[])[]),((string,bool)[],(string,bool[])[]),((string,bytes32)[],(string,bytes32[])[]),((string,bytes)[],(string,bytes[])[]),((string,string)[],(string,string[])[]))';
const EVENT_LOG2 = ethers.id(`EventLog2(address,string,string,bytes32,bytes32,${LOG_DATA})`);
const ORDER_CREATED = ethers.id('OrderCreated');
const pad32 = a => ethers.zeroPadValue(a, 32).toLowerCase();
const isCreated = (l, account) => !l.removed && String(l.address).toLowerCase() === C.ADDRESSES.eventEmitter && l.topics?.[0] === EVENT_LOG2
  && l.topics[1] === ORDER_CREATED && String(l.topics[3]).toLowerCase() === pad32(account);

/** The keys of the account's orders GMX logged as created in a transaction's receipt. */
function createdKeys(receipt, account) {
  return (receipt?.logs || []).filter(l => isCreated(l, account)).map(l => String(l.topics[2]).toLowerCase());
}

/**
 * The transaction that created the account's order `key`, from GMX's OrderCreated log between two blocks and that
 * transaction itself: { tx_hash, from, nonce }, or null if no such log is there.
 */
const CREATED_SPAN = 10000; // blocks a log read asks for at once: well within what endpoints answer (#265 review 8)
async function createdBy(account, key, { fromBlock, toBlock }) {
  const want = String(key).toLowerCase();
  // Read in spans, newest first, so a range back a day or more is never refused whole; a span the configured endpoint
  // refuses is asked of the endpoints that answer log queries (#265 review 8). A span that can't be read throws.
  let log = null;
  for (let to = Number(toBlock); !log && to >= Number(fromBlock); to -= CREATED_SPAN) {
    const filter = { address: C.ADDRESSES.eventEmitter, fromBlock: ethers.toQuantity(Math.max(Number(fromBlock), to - CREATED_SPAN + 1)), toBlock: ethers.toQuantity(to), topics: [EVENT_LOG2, ORDER_CREATED, want, pad32(account)] };
    const logs = await rpc.evmRpc(C.CHAIN, 'eth_getLogs', [filter]).catch(() => rpc.evmLogs(C.CHAIN, filter));
    log = (logs || []).find(l => isCreated(l, account) && String(l.topics[2]).toLowerCase() === want) || null;
  }
  if (!log) return null;
  const tx = await rpc.evmRpc(C.CHAIN, 'eth_getTransactionByHash', [log.transactionHash]);
  if (!tx) throw new Error('the transaction that created the order couldn\'t be read');
  return { tx_hash: String(log.transactionHash).toLowerCase(), from: String(tx.from).toLowerCase(), nonce: Number(BigInt(tx.nonce)), block: Number(BigInt(log.blockNumber)) };
}

/**
 * Whether transaction `txHash` created the account's order `key`: from its receipt, or, when no receipt is served, from
 * the transaction's own block's OrderCreated logs (a reverted transaction logs nothing). null: not seen mined.
 */
async function createdIn(account, key, txHash) {
  const want = String(key).toLowerCase(); const hash = String(txHash).toLowerCase();
  const receipt = await rpc.evmRpc(C.CHAIN, 'eth_getTransactionReceipt', [hash]);
  if (receipt) return Number(receipt.status) === 1 && createdKeys(receipt, account).includes(want);
  const tx = await rpc.evmRpc(C.CHAIN, 'eth_getTransactionByHash', [hash]);
  if (!tx?.blockNumber) return null;
  const block = ethers.toQuantity(Number(BigInt(tx.blockNumber)));
  const logs = await rpc.evmRpc(C.CHAIN, 'eth_getLogs', [{ address: C.ADDRESSES.eventEmitter, fromBlock: block, toBlock: block, topics: [EVENT_LOG2, ORDER_CREATED, want, pad32(account)] }]);
  return (logs || []).some(l => isCreated(l, account) && String(l.topics[2]).toLowerCase() === want && String(l.transactionHash).toLowerCase() === hash);
}

const ORDERS_PAGE = 100;
const ORDERS_MOST = 1000;
/**
 * The wallet's open GMX orders, through GMX's Reader: every page of them (an order past the first hundred is never
 * missed), all at one block (`block`; else the latest, and once there's more than one page, a block read then, from the
 * first page again). More than ORDERS_MOST, or a page that can't be read, throws: never taken as all of them. With `key`,
 * it stops at the page that has that order (found is found, whatever later pages hold: a cancel never waits on them);
 * not found still means a complete read. With `partial`, a later page that can't be read, or more than ORDERS_MOST,
 * returns what was read, `complete: false` on the list (to show, never to decide an order is gone) (#265 review).
 */
async function orders(owner, { block = null, key = null, partial = false } = {}) {
  let tag = block === null ? 'latest' : ethers.toQuantity(block);
  const want = key ? String(key).toLowerCase() : null;
  let list = [];
  let first = null; // the first page, read before the rest were pinned to one block: what a partial read falls back to
  let complete = true;
  for (let start = 0; ; start += ORDERS_PAGE) {
    let page;
    try {
      [page] = await call(C.ADDRESSES.reader, C.READER, 'getAccountOrders', [C.ADDRESSES.dataStore, owner, start, start + ORDERS_PAGE], tag);
    } catch (err) {
      // For display, what was read is shown as partial, the first page at least once it was read (#265 review 5).
      if (partial && (start > 0 || first)) { complete = false; if (!list.length) list = first; break; }
      throw err;
    }
    if (start >= ORDERS_MOST && page.length) { // exactly ORDERS_MOST is all of them; one more is too many
      if (partial) { complete = false; break; }
      throw new Error(`the account has more than ${ORDERS_MOST} GMX orders`);
    }
    list.push(...page);
    if (want && page.some(x => String(x.orderKey).toLowerCase() === want)) break;
    if (page.length < ORDERS_PAGE) break;
    if (tag === 'latest') { // more than one page: every page at one block, so none moves between two reads
      let at;
      try { at = Number(BigInt(await rpc.evmRpc(C.CHAIN, 'eth_blockNumber', []))); } catch (err) {
        if (partial) { complete = false; break; }
        throw err;
      }
      tag = ethers.toQuantity(at);
      first = list;
      list = [];
      start = -ORDERS_PAGE;
    }
  }
  const out = list.map(({ orderKey, order: o }) => ({
    key: orderKey, market: o.addresses.market.toLowerCase(), collateral_token: o.addresses.initialCollateralToken.toLowerCase(),
    receiver: o.addresses.receiver.toLowerCase(), ui_fee_receiver: o.addresses.uiFeeReceiver.toLowerCase(),
    type: C.ORDER_TYPE_NAME[Number(o.numbers.orderType)] || String(o.numbers.orderType), order_type: Number(o.numbers.orderType),
    is_long: o.flags.isLong, size_usd: o.numbers.sizeDeltaUsd, collateral_delta: o.numbers.initialCollateralDeltaAmount,
    trigger_price: o.numbers.triggerPrice, acceptable_price: o.numbers.acceptablePrice, ui_fee_factor: o.numbers.uiFeeFactor,
    frozen: o.flags.isFrozen, updated_at: Number(o.numbers.updatedAtTime),
  }));
  out.complete = complete;
  return out;
}

/**
 * A referral code on GMX's ReferralStorage: who GMX records as its owner, and the owner's tier (GMX's share of its own
 * position fee given back, and how much of that goes to the trader as a discount), both in basis points. Cached ten
 * minutes: they change only when the owner or GMX's governance changes them.
 */
async function referralCode(code32) {
  return cached(`gmx:referral:${code32}`, 600, async () => {
    const RS = C.ADDRESSES.referralStorage;
    const [owner] = await call(RS, C.REFERRAL_STORAGE, 'codeOwners', [code32]);
    if (/^0x0{40}$/i.test(owner)) return { owner: null, total_rebate_bps: 0, discount_share_bps: 0 };
    const [[tier], [custom]] = await Promise.all([call(RS, C.REFERRAL_STORAGE, 'referrerTiers', [owner]), call(RS, C.REFERRAL_STORAGE, 'referrerDiscountShares', [owner])]);
    const [totalRebate, discountShare] = await call(RS, C.REFERRAL_STORAGE, 'tiers', [tier]);
    // ReferralUtils.getReferralInfo: the owner's own discount share, when set, replaces the tier's.
    return { owner: owner.toLowerCase(), tier: Number(tier), total_rebate_bps: Number(totalRebate), discount_share_bps: Number(custom || discountShare) };
  });
}

/** The referral code GMX records for a trader (zero when they have none). Read fresh: an order can set it. */
async function traderReferralCode(account) {
  const [code] = await call(C.ADDRESSES.referralStorage, C.REFERRAL_STORAGE, 'traderReferralCodes', [account]);
  return code;
}

module.exports = { uints, settings, wallet, weth, positions, positionsMany, orders, createdKeys, createdBy, createdIn, EVENT_LOG2, ORDER_CREATED, referralCode, traderReferralCode, MULTICALL3, ARBSYS };
