/**
 * Stand-ins for GMX on Arbitrum, for test/gmx.test.js and test/browser/gmxPage.js: GMX's API (ETH and BTC markets,
 * plus markets the page must leave out) and an Arbitrum node answering GMX's DataStore (through Multicall3), USDC,
 * ETH balances and GMX's Reader. install() replaces providers/rpc's evmRpc and providers/gmx's transport.
 */
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

function install({ U, RECEIVER }) {
  const C = require('../../src/gmx/constants');
  const rpc = require('../../src/providers/rpc');
  const gmxApi = require('../../src/providers/gmx');
  const ETH_MARKET = '0x70d95587d40a2caf56bd97485ab3eec10bee6336';
  const BTC_MARKET = '0x47c031236e19d024b42f8ae6780e44a573170703';
  const WBTC = '0x47904963fc8b2340414262125af798b9655e58cd';
  const e30 = 10n ** 30n;
  const GAS_PRICE = 20000000n; // 0.02 gwei
  // GMX's API: ETH at $1,999 to $2,001 (18 decimals: USD per wei × 1e30 = price × 1e12), BTC at $60,000 (8 decimals).
  const api = { pricedAt: () => Date.now() };
  gmxApi.setTransport(async url => {
    const path = new URL(url).pathname;
    if (path === '/markets/info') {
      if (api.infoFails) return { status: 503, data: null };
      return { status: 200, data: { markets: [
        { name: 'ETH/USD [WETH-USDC]', marketToken: ethers.getAddress(ETH_MARKET), indexToken: ethers.getAddress(C.ADDRESSES.weth), longToken: ethers.getAddress(C.ADDRESSES.weth), shortToken: ethers.getAddress(C.ADDRESSES.usdc), isListed: true, openInterestLong: (3000000n * e30).toString(), openInterestShort: (2000000n * e30).toString(), availableLiquidityLong: (500000n * e30).toString(), availableLiquidityShort: (1000n * e30).toString() },
        { name: 'BTC/USD [WBTC-USDC]', marketToken: ethers.getAddress(BTC_MARKET), indexToken: ethers.getAddress(WBTC), longToken: ethers.getAddress(WBTC), shortToken: ethers.getAddress(C.ADDRESSES.usdc), isListed: true, openInterestLong: '0', openInterestShort: '0', availableLiquidityLong: (100000n * e30).toString(), availableLiquidityShort: (100000n * e30).toString() },
        // Not traded here: unlisted, a swap-only market, and one whose short token isn't USDC.
        { name: 'OLD', marketToken: '0x' + '11'.repeat(20), indexToken: C.ADDRESSES.weth, longToken: C.ADDRESSES.weth, shortToken: C.ADDRESSES.usdc, isListed: false },
        { name: 'SWAP', marketToken: '0x' + '12'.repeat(20), indexToken: '0x0000000000000000000000000000000000000000', longToken: C.ADDRESSES.weth, shortToken: C.ADDRESSES.usdc, isListed: true },
        { name: 'BTC/USD [BTC-BTC]', marketToken: '0x' + '13'.repeat(20), indexToken: WBTC, longToken: WBTC, shortToken: WBTC, isListed: true },
      ] } };
    }
    if (path === '/markets') return { status: 200, data: { markets: [{ name: 'ETH/USD [WETH-USDC]', marketToken: ethers.getAddress(ETH_MARKET) }, { name: 'BTC/USD [WBTC-USDC]', marketToken: ethers.getAddress(BTC_MARKET) }, { name: 'BTC/USD [BTC-BTC]', marketToken: '0x' + '13'.repeat(20) }] } };
    if (path === '/tokens') return { status: 200, data: { tokens: [{ symbol: 'ETH', address: ethers.getAddress(C.ADDRESSES.weth), decimals: 18 }, { symbol: 'BTC', address: ethers.getAddress(WBTC), decimals: 8 }, { symbol: 'USDC', address: ethers.getAddress(C.ADDRESSES.usdc), decimals: 6 }] } };
    if (path === '/prices/tickers') {
      return { status: 200, data: [
        { tokenAddress: ethers.getAddress(C.ADDRESSES.weth), tokenSymbol: 'ETH', minPrice: (1999n * 10n ** 12n).toString(), maxPrice: (2001n * 10n ** 12n).toString(), updatedAt: api.pricedAt() },
        { tokenAddress: ethers.getAddress(WBTC), tokenSymbol: 'BTC', minPrice: (60000n * 10n ** 22n).toString(), maxPrice: (60000n * 10n ** 22n).toString(), updatedAt: api.pricedAt() },
        { tokenAddress: ethers.getAddress(C.ADDRESSES.usdc), tokenSymbol: 'USDC', minPrice: (10n ** 24n).toString(), maxPrice: (10n ** 24n).toString(), updatedAt: api.pricedAt() },
      ] };
    }
    if (path === '/prices/candles') {
      // The chart's candles (GMX's oracle prices, newest first, no volume): around $2,000 for ETH, $60,000 for BTC.
      const q = new URL(url).searchParams;
      const base = q.get('tokenSymbol') === 'BTC' ? 60000 : 2000;
      const sec = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 }[q.get('period')];
      if (!sec) return { status: 400, data: { error: 'unsupported period' } };
      const now = Math.floor(Date.now() / 1000 / sec) * sec;
      return { status: 200, data: { period: q.get('period'), candles: Array.from({ length: Number(q.get('limit') || 100) }, (_, i) => {
        const o = base * (1 + 0.004 * Math.sin(i / 6)); const c = base * (1 + 0.004 * Math.sin((i + 1) / 6));
        return [now - i * sec, o, Math.max(o, c) * 1.001, Math.min(o, c) * 0.999, c];
      }) } };
    }
    return { status: 404, data: null };
  });

  // Arbitrum: GMX's DataStore (through Multicall3), USDC, ETH balances and GMX's Reader.
  const ARBSYS = '0x0000000000000000000000000000000000000064';
  const ARB_SYS = new ethers.Interface(['function arbBlockNumber() view returns (uint256)']);
  const MC = new ethers.Interface(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)']);
  const chainState = {
    uints: {
      [C.KEYS.ESTIMATED_GAS_FEE_BASE_AMOUNT_V2_1]: 130000n, [C.KEYS.ESTIMATED_GAS_FEE_PER_ORACLE_PRICE]: 330000n,
      [C.KEYS.ESTIMATED_GAS_FEE_MULTIPLIER_FACTOR]: e30, [C.KEYS.INCREASE_ORDER_GAS_LIMIT]: 3000000n,
      [C.KEYS.DECREASE_ORDER_GAS_LIMIT]: 3000000n, [C.KEYS.SINGLE_SWAP_GAS_LIMIT]: 1000000n,
      [C.KEYS.MIN_COLLATERAL_USD]: e30, [C.KEYS.MIN_POSITION_SIZE_USD]: e30, [C.KEYS.MAX_UI_FEE_FACTOR]: 10n ** 27n,
      [C.minCollateralFactorKey(ETH_MARKET)]: 5n * 10n ** 27n, // 0.5%: GMX allows 200×
      [C.minCollateralFactorKey(BTC_MARKET)]: 4n * 10n ** 28n, // 4%: GMX allows 25×
      [C.uiFeeFactorKey(RECEIVER)]: 10n ** 26n, // 0.01%, as RektBull's receiver sets it
    },
    usdc: 1000n * 10n ** 6n, allowance: 0n, eth: 10n ** 17n, positions: [], orders: [],
    weth: 10n ** 16n, wethAllowance: 0n, // the wallet's WETH and its approval to GMX's Router (an automatic key's top-ups)
    accounts: {}, failAccounts: new Set(), multicallFails: false, // other accounts' positions, read together (followed traders)
    block: 1000, blocks: null, reads: [], // the Arbitrum block those reads are at, and the accounts each read named
    // GMX's ReferralStorage: code owners, traders' codes, and the tiers as they are live (tier 0: 10% back, half to the trader).
    referral: { owners: {}, traderCodes: {}, referrerTiers: {}, discountShares: {}, tiers: { 0: [1000n, 5000n], 1: [2000n, 5000n], 2: [2500n, 4000n] } },
  };
  const calls = [];
  // The log-query endpoints are this same stand-in (never the network).
  rpc.evmLogs = (chain, filter) => rpc.evmRpc(chain, 'eth_getLogs', [filter]);
  rpc.evmRpc = async (chain, method, params) => {
    assert.equal(chain, 'arbitrum');
    calls.push(method);
    if (method === 'eth_gasPrice') return '0x' + GAS_PRICE.toString(16);
    if (method === 'eth_getBalance') return '0x' + chainState.eth.toString(16);
    if (method === 'eth_blockNumber') return ethers.toQuantity(chainState.block); // the block a read of many pages pins
    assert.equal(method, 'eth_call');
    const { to, data } = params[0];
    if (to === '0xca11bde05977b3631167028862be2a173976ca11') {
      const [list] = MC.decodeFunctionData('aggregate3', data);
      if (list.length && list[0].target.toLowerCase() === ARBSYS) {
        // Several accounts' positions at once (gmx/chain.positionsMany), first Arbitrum's block (chainState.block, or
        // chainState.blocks() to change it per read): chainState.accounts[account], or a failed read.
        if (chainState.multicallFails) throw new Error('the node refused the call');
        const block = chainState.blocks ? chainState.blocks() : chainState.block;
        chainState.reads.push(list.slice(1).map(c => C.READER.parseTransaction({ data: c.callData }).args[1].toLowerCase()));
        return MC.encodeFunctionResult('aggregate3', [list.map((c, i) => {
          if (i === 0) return { success: true, returnData: ARB_SYS.encodeFunctionResult('arbBlockNumber', [block]) };
          const d = C.READER.parseTransaction({ data: c.callData });
          const who = d.args[1].toLowerCase();
          if (chainState.failAccounts.has(who)) return { success: false, returnData: '0x' };
          return { success: true, returnData: C.READER.encodeFunctionResult('getAccountPositions', [chainState.accounts[who] || []]) };
        })]);
      }
      return MC.encodeFunctionResult('aggregate3', [list.map(c => {
        assert.equal(c.target.toLowerCase(), C.ADDRESSES.dataStore);
        const [key] = C.DATA_STORE.decodeFunctionData('getUint', c.callData);
        return { success: true, returnData: C.DATA_STORE.encodeFunctionResult('getUint', [chainState.uints[key] ?? 0n]) };
      })]);
    }
    if (to === C.ADDRESSES.usdc) {
      const d = C.ERC20.parseTransaction({ data });
      if (d.name === 'balanceOf') return C.ERC20.encodeFunctionResult('balanceOf', [chainState.usdc]);
      assert.equal(d.args[1].toLowerCase(), C.ADDRESSES.router, 'the allowance read is for GMX\'s Router');
      return C.ERC20.encodeFunctionResult('allowance', [chainState.allowance]);
    }
    if (to === C.ADDRESSES.weth) {
      const d = C.ERC20.parseTransaction({ data });
      if (d.name === 'balanceOf') return C.ERC20.encodeFunctionResult('balanceOf', [chainState.weth]);
      assert.equal(d.args[1].toLowerCase(), C.ADDRESSES.router, 'the allowance read is for GMX\'s Router');
      return C.ERC20.encodeFunctionResult('allowance', [chainState.wethAllowance]);
    }
    if (to === C.ADDRESSES.reader) {
      const d = C.READER.parseTransaction({ data });
      assert.equal(d.args[0].toLowerCase(), C.ADDRESSES.dataStore);
      if (d.name === 'getAccountPositions') {
        const who = d.args[1].toLowerCase();
        if (chainState.failAccounts.has(who)) throw new Error('the node refused the call');
        return C.READER.encodeFunctionResult('getAccountPositions', [who === U ? chainState.positions : (chainState.accounts[who] || [])]);
      }
      // Read as GMX's Reader does: the orders from start to end, at the block asked for (recorded).
      (chainState.orderReads ||= []).push(params[1]);
      if (chainState.ordersFail && (!chainState.ordersFailFrom || Number(d.args[2]) >= chainState.ordersFailFrom)) throw new Error(chainState.ordersFail);
      return C.READER.encodeFunctionResult('getAccountOrders', [chainState.orders.slice(Number(d.args[2]), Number(d.args[3]))]);
    }
    if (to === C.ADDRESSES.referralStorage) {
      const d = C.REFERRAL_STORAGE.parseTransaction({ data });
      const r = chainState.referral;
      if (r.fail) throw new Error('execution reverted (test: ReferralStorage read fails)');
      if (r.delayMs) await new Promise(res => setTimeout(res, r.delayMs));
      const a = String(d.args[0]).toLowerCase();
      if (d.name === 'codeOwners') return C.REFERRAL_STORAGE.encodeFunctionResult('codeOwners', [r.owners[a] || ethers.ZeroAddress]);
      if (d.name === 'traderReferralCodes') return C.REFERRAL_STORAGE.encodeFunctionResult('traderReferralCodes', [r.traderCodes[a] || ethers.ZeroHash]);
      if (d.name === 'referrerTiers') return C.REFERRAL_STORAGE.encodeFunctionResult('referrerTiers', [r.referrerTiers[a] || 0n]);
      if (d.name === 'referrerDiscountShares') return C.REFERRAL_STORAGE.encodeFunctionResult('referrerDiscountShares', [r.discountShares[a] || 0n]);
      if (d.name === 'tiers') return C.REFERRAL_STORAGE.encodeFunctionResult('tiers', r.tiers[Number(d.args[0])] || [0n, 0n]);
    }
    throw new Error(`unexpected call to ${to}`);
  };

  const position = ({ account = U, market = ETH_MARKET, isLong = true, sizeUsd = 1000n * e30, tokens = 5n * 10n ** 17n, collateral = 200n * 10n ** 6n, collateralToken = C.ADDRESSES.usdc, at = 1764000000n } = {}) => ({
    addresses: { account, market, collateralToken },
    numbers: { sizeInUsd: sizeUsd, sizeInTokens: tokens, collateralAmount: collateral, pendingImpactAmount: 0n, realizedUncappedPnlUsd: 0n, realizedPnlUsd: 0n, cappedPnlPoolTokenAmount: 0n, borrowingFactor: 0n, fundingFeeAmountPerSize: 0n, longTokenClaimableFundingAmountPerSize: 0n, shortTokenClaimableFundingAmountPerSize: 0n, increasedAtTime: at, decreasedAtTime: 0n, cappedPnlReferencePoolPnlUsd: 0n, cappedPnlAllowancePerPrice: 0n },
    flags: { isLong },
  });
  const order = (key, { type = C.ORDER_TYPE.StopLossDecrease, trigger = 1800n * 10n ** 12n } = {}) => ({
    orderKey: key,
    order: {
      addresses: { account: U, receiver: U, cancellationReceiver: U, callbackContract: ethers.ZeroAddress, uiFeeReceiver: RECEIVER, market: ETH_MARKET, initialCollateralToken: C.ADDRESSES.usdc, swapPath: [] },
      numbers: { orderType: type, decreasePositionSwapType: 1, sizeDeltaUsd: 1000n * e30, initialCollateralDeltaAmount: 0n, triggerPrice: trigger, acceptablePrice: 0n, executionFee: 1n, callbackGasLimit: 0n, minOutputAmount: 0n, uiFeeFactor: 10n ** 26n, updatedAtTime: 1n, validFromTime: 0n, srcChainId: 0n },
      flags: { isLong: true, shouldUnwrapNativeToken: false, isFrozen: false, autoCancel: true },
      _dataList: [],
    },
  });

  return { C, rpc, gmxApi, api, chainState, calls, position, order, ETH_MARKET, BTC_MARKET, WBTC, e30, GAS_PRICE };
}

module.exports = { install };
