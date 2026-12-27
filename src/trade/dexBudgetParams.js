/**
 * The DEX Budgets contract's constructor settings per chain (contracts/contracts/RektBullDexBudgets.sol,
 * docs/BUDGET_ORDERS.md "DEX pools"): automatic copy buys in ordinary DEX pools, the owner's decision of 3 December
 * 2026. The contract can't be changed once deployed: its quote assets and venues (each DEX's factory, how it finds a
 * coin's pool there, and how that pool swaps) are fixed in it. This one list is read by the checks on copies of each
 * chain (contracts/test/dexBudgets*.test.js), by the trade service, and by the deployment.
 *
 * Every factory below was read onchain on 3 December 2026 (Robinhood Chain's on 6 December): each returned its pool for the chain's wrapped native coin
 * and USDC (Uniswap v2 and v3, SushiSwap v2, PancakeSwap v2 and v3, Camelot v2 and v3, Aerodrome's classic factory and
 * Slipstream's first factory); Slipstream's second factory has no WETH/USDC pool at tick spacing 100 but is
 * Aerodrome's newer concentrated-liquidity factory. Uniswap v4's PoolManager has code at each address.
 */
const { TRADE_CHAINS } = require('./chains');

const FEE_BPS = 100; // 1%: the contract's own cap (MAX_FEE_BPS)

// The contract's lookup and swap kinds (LOOKUP_*, SWAP_*).
const LOOKUP = { getPair: 1, getPoolVolatile: 2, getPoolFee: 3, getPoolTick: 4, poolByPair: 5, v4: 6 };
const SWAP = { v2: 1, v2Priced: 2, v3: 3, v4: 4 };

const v2 = (name, factory, feeBps) => ({ name, lookup: LOOKUP.getPair, swapKind: SWAP.v2, feeBps, factory });
const v3 = (name, factory) => ({ name, lookup: LOOKUP.getPoolFee, swapKind: SWAP.v3, feeBps: 0, factory });
const v4 = factory => ({ name: 'Uniswap v4', lookup: LOOKUP.v4, swapKind: SWAP.v4, feeBps: 0, factory });

const UNI_V3 = '0x1f98431c8ad98523631ae4a59f267346ea31f984'; // Ethereum and Arbitrum
const PCS_V3 = '0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865'; // the same on every chain
const bases = chain => TRADE_CHAINS[chain].bases;

// 0x (the contract's venue ZEROEX, 255): only for a coin no venue below has. AllowanceHolder (Cancun chains; the same
// code at the same address on all five, read 6 December 2026) and the Settler registry (0x's Deployer), whose
// ownerOf(2) names the Settler an AllowanceHolder call reaches. Both are fixed in the contract; Settler is read from the
// registry at each trade, as 0x asks integrators to (never a Settler address written down).
const ZEROEX = { venue: 255, allowanceHolder: '0x0000000000001ff3684f28c67538d4d072c22734', registry: '0x00000000000004533fe15556b1e086bb1a72ceae', settlerFeature: 2 };

// A venue's id in the contract is its place in the list, from 1.
const PARAMS = {
  ethereum: {
    chainId: 1,
    wrapped: bases('ethereum').WETH.address,
    stableQuotes: [bases('ethereum').USDC.address, '0xdac17f958d2ee523a2206206994597c13d831ec7'], // USDC, USDT
    venues: [
      v2('Uniswap v2', '0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f', 30),
      v2('SushiSwap v2', '0xc0aee478e3658e2610c5f7a4a2e1777ce9e4f2ac', 30),
      v3('Uniswap v3', UNI_V3),
      v3('PancakeSwap v3', PCS_V3),
      v4('0x000000000004444c5dc75cb358380d2e3de08a90'),
    ],
  },
  arbitrum: {
    chainId: 42161,
    wrapped: bases('arbitrum').WETH.address,
    stableQuotes: [bases('arbitrum').USDC.address, '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9'], // USDC, USDT
    venues: [
      v2('Uniswap v2', '0xf1d7cc64fb4452f05c498126312ebe29f30fbcf9', 30),
      v2('SushiSwap v2', '0xc35dadb65012ec5796536bd9864ed8773abc74c4', 30),
      { name: 'Camelot v2', lookup: LOOKUP.getPair, swapKind: SWAP.v2Priced, feeBps: 0, factory: '0x6eccab422d763ac031210895c81787e87b43a652' },
      v3('Uniswap v3', UNI_V3),
      v3('PancakeSwap v3', PCS_V3),
      { name: 'Camelot v3', lookup: LOOKUP.poolByPair, swapKind: SWAP.v3, feeBps: 0, factory: '0x1a3c9b1d2f0529d97f2afc5136cc23e58f1fd35b' },
      v4('0x360e68faccca8ca495c1b759fd9eee466db9fb32'),
    ],
  },
  base: {
    chainId: 8453,
    wrapped: bases('base').WETH.address,
    stableQuotes: [bases('base').USDC.address],
    venues: [
      v2('Uniswap v2', '0x8909dc15e40173ff4699343b6eb8132c65e18ec6', 30),
      v3('Uniswap v3', '0x33128a8fc17869897dce68ed026d694621f6fdfd'),
      v3('PancakeSwap v3', PCS_V3),
      { name: 'Aerodrome', lookup: LOOKUP.getPoolVolatile, swapKind: SWAP.v2Priced, feeBps: 0, factory: '0x420dd381b31aef6683db6b902084cb0ffece40da' },
      { name: 'Aerodrome Slipstream', lookup: LOOKUP.getPoolTick, swapKind: SWAP.v3, feeBps: 0, factory: '0x5e7bb104d84c7cb9b682aac2f3d509f5f406809a' },
      { name: 'Aerodrome Slipstream (new)', lookup: LOOKUP.getPoolTick, swapKind: SWAP.v3, feeBps: 0, factory: '0xade65c38cd4849adba595a4323a8c7ddfe89716a' },
      v4('0x498581ff718922c3f8e6a244956af099b2652b2b'),
    ],
  },
  bsc: {
    chainId: 56,
    wrapped: bases('bsc').WBNB.address,
    stableQuotes: [bases('bsc').USDT.address, bases('bsc').USDC.address],
    venues: [
      v2('PancakeSwap v2', '0xca143ce32fe78f1f7019d7d551a6402fc5350c73', 25),
      v2('Uniswap v2', '0x8909dc15e40173ff4699343b6eb8132c65e18ec6', 30),
      v3('PancakeSwap v3', PCS_V3),
      v3('Uniswap v3', '0xdb1d10011ad0ff90774d0c6bb92e5c5c8b4461f7'),
      v4('0x28e2ea090877bf75740558f6bfb36a5ffee9e9df'),
    ],
  },
  // Robinhood Chain (added 6 December 2026): only venues whose code is the same as a deployment already listed here,
  // read onchain that day (each contract's code with its own address masked: Uniswap's factory and PoolManager keep
  // their own address in their code). Uniswap v2's factory is Base's; Uniswap v3's and SushiSwap v3's are Uniswap v3's
  // factory, as on Arbitrum; the PoolManager is Base's and Arbitrum's. The chain's dollar is Paxos's USDG.
  // Not included: Aero and Ramses v3 pools there swap like Slipstream and Uniswap v3, but their factories' code is
  // their own (Aero's has an owner and a pool implementation it names), so they need a review of their own first.
  robinhood: {
    chainId: 4663,
    wrapped: bases('robinhood').WETH.address,
    stableQuotes: [bases('robinhood').USDG.address],
    venues: [
      v2('Uniswap v2', '0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f', 30),
      v3('Uniswap v3', '0x1f7d7550b1b028f7571e69a784071f0205fd2efa'),
      v3('SushiSwap v3', '0xe51960f1b45f1c9fb6d166e6a884f866fc70433b'),
      v4('0x8366a39cc670b4001a1121b8f6a443a643e40951'),
    ],
  },
};

/** A venue's id (its place in the chain's list, from 1) by name. */
const venueId = (chain, name) => {
  const i = (PARAMS[chain]?.venues || []).findIndex(v => v.name === name);
  if (i < 0) throw new Error(`no DEX Budgets venue ${name} on ${chain}`);
  return i + 1;
};

/** The constructor's one argument, its Config struct, in field order. */
const constructorConfig = (chain, feeWallet) => {
  const p = PARAMS[chain];
  if (!p) throw new Error(`no DEX Budgets parameters for ${chain}`);
  return {
    feeWallet, feeBps: FEE_BPS, wrapped: p.wrapped, stableQuotes: p.stableQuotes,
    venues: p.venues.map(({ lookup, swapKind, feeBps, factory }) => ({ lookup, swapKind, feeBps, factory })),
    zeroExAllowanceHolder: ZEROEX.allowanceHolder, zeroExRegistry: ZEROEX.registry,
  };
};

// The stablecoins each contract takes, in PARAMS[chain].stableQuotes's order, with their decimals (USDT and USDC on BNB
// Chain have 18; Robinhood Chain's dollar is Paxos's USDG).
const STABLES = {
  ethereum: [['USDC', 6], ['USDT', 6]], arbitrum: [['USDC', 6], ['USDT', 6]], base: [['USDC', 6]], bsc: [['USDT', 18], ['USDC', 18]], robinhood: [['USDG', 6]],
};

module.exports = { PARAMS, FEE_BPS, LOOKUP, SWAP, ZEROEX, STABLES, venueId, constructorConfig };
