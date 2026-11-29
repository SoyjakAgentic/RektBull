/**
 * The Meme Budgets contract's constructor settings per chain (contracts/contracts/RektBullMemeBudgets.sol,
 * docs/BUDGET_ORDERS.md "BNB Chain and Base"). Like the Meme Router, the contract can't be changed once deployed:
 * the launchpads it trades, their token code and Clanker's hooks are fixed in it. This one list is read by the checks
 * on copies of each chain (contracts/scripts/memeBudgets*Check.js), by the trade service, and by the deployment.
 *
 * Read onchain on 29 November 2026:
 *   BNB Chain  four.meme's TokenManager2; every four.meme token is an EIP-1167 clone of one implementation
 *              (0x7330…5c94: 40 of the newest tokens and both coins that graduated in the two days before). A coin
 *              priced in BNB names WBNB as its quote(). Graduated coins trade in a PancakeSwap v2 pool with WBNB,
 *              the one PancakeSwap's v2 factory records (four.meme's LiquidityAdded transaction creates it there).
 *   Base       Virtuals' BondingV5 and FRouterV3, priced in VIRTUAL. A coin that graduates keeps trading as the same
 *              token in a Uniswap v2 pool with VIRTUAL (BondingV5's source); none graduated in the 30 days read.
 *              Clanker's v4 factory: its coins trade on Uniswap v4 from launch, paired with WETH, in a pool keyed by
 *              Clanker's hook, the dynamic-fee flag and tick spacing 200 (130 of 132 pools read over 7 days; one
 *              used 100 and isn't supported). The hooks listed are the two Clanker's factory used in that time.
 */
const { TRADE_CHAINS } = require('./chains');
const lp = require('../services/launchpads');

const FEE_BPS = 100; // 1%: the contract's own cap (MAX_FEE_BPS)
const ZERO = '0x0000000000000000000000000000000000000000';

const VENUES = { fourmeme_curve: 1, v2: 2, virtuals_curve: 3, clanker_v4: 4 };

const PARAMS = {
  bsc: {
    chainId: 56,
    wrapped: TRADE_CHAINS.bsc.bases.WBNB.address,
    fourMemeManager: lp.FOURMEME.tokenManager,
    fourMemeTokenImplementations: ['0x7330d8865f4b6800b72bdd73e2007833a5d45c94'],
    v2Factory: '0xca143ce32fe78f1f7019d7d551a6402fc5350c73', // PancakeSwap v2
    v2FeeBps: 25,
    virtualsBonding: ZERO, virtualsRouter: ZERO, virtualToken: ZERO,
    clankerFactory: ZERO, clankerHooks: [], clankerTickSpacing: 0, poolManager: ZERO,
  },
  base: {
    chainId: 8453,
    wrapped: TRADE_CHAINS.base.bases.WETH.address,
    fourMemeManager: ZERO, fourMemeTokenImplementations: [],
    v2Factory: '0x8909dc15e40173ff4699343b6eb8132c65e18ec6', // Uniswap v2
    v2FeeBps: 30,
    virtualsBonding: lp.ADDR.bondingV5,
    virtualsRouter: lp.ADDR.frouterV3,
    virtualToken: lp.VIRTUAL,
    clankerFactory: lp.ADDR.clanker,
    clankerHooks: ['0xb429d62f8f3bffb98cdb9569533ea23bf0ba28cc', '0xd60d6b218116cfd801e28f78d011a203d2b068cc'],
    clankerTickSpacing: 200,
    poolManager: '0x498581ff718922c3f8e6a244956af099b2652b2b', // Uniswap v4
  },
};

/** The constructor's one argument, its Config struct, in field order. */
const constructorConfig = (chain, feeWallet) => {
  const p = PARAMS[chain];
  if (!p) throw new Error(`no Meme Budgets parameters for ${chain}`);
  return {
    feeWallet, feeBps: FEE_BPS, wrapped: p.wrapped,
    fourMemeManager: p.fourMemeManager, fourMemeTokenImplementations: p.fourMemeTokenImplementations,
    v2Factory: p.v2Factory, v2FeeBps: p.v2FeeBps,
    virtualsBonding: p.virtualsBonding, virtualsRouter: p.virtualsRouter, virtualToken: p.virtualToken,
    clankerFactory: p.clankerFactory, clankerHooks: p.clankerHooks, clankerTickSpacing: p.clankerTickSpacing,
    poolManager: p.poolManager,
  };
};

module.exports = { PARAMS, FEE_BPS, VENUES, constructorConfig };
