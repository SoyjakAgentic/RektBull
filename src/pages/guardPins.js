/**
 * The signing guard's pins (docs/SIGNING_GUARD.md): every address the browser's signing guard (public/guard.js)
 * accepts in a request the user's wallet signs, by chain, with what each may be asked for.
 *
 * The guard is there for the day RektBull's API is taken over: it checks what the API prepared before the wallet
 * shows it, against this list. So the list can't come from the API. Here it's built from the same constants the
 * server's own builders use (and the address settings), as `window.RB_PINS = {…}`, served with the rest of a build at
 * /b/<build>/guard-pins.js (src/pages/site.js). CI builds it from the committed, owner-reviewed configuration
 * (deploy/public-settings.json) into a bucket only CI writes; outside production the app builds it from its own
 * settings (docs/SIGNING_GUARD.md, "Hosting").
 *
 *   evm[chainId].contracts  { address: { name, kind } }: contracts a call may go to; `kind` names the guard's own
 *                           rule for that contract's functions (public/guard.js KINDS).
 *   evm[chainId].spenders   { address: { name, unlimited?, operator? } }: who an approval may name; `unlimited` for
 *                           an approval of everything (RektBull's audited routers, Polymarket's exchanges), `operator`
 *                           for setApprovalForAll.
 *   evmPayees               { address: name }: RektBull's fee wallets and treasuries (transfers may go there).
 *   typed                   what EIP-712 messages may name (builders, agents, session keys, verifying contracts).
 *   solana                  programs a transaction may call, fee wallets, the order program's executor and checker.
 */
const env = require('../config/env');
const { EVM, WALLET_EVM } = require('../providers/chains');
const { TRADE_CHAINS } = require('../trade/chains');
const cow = require('../trade/cow');
const crosschain = require('../trade/crosschain');
const lifiFacets = require('../trade/lifiFacets');
const { ethers } = require('ethers');
const gmx = require('../gmx/constants');
const gmxSubaccount = require('../gmx/subaccount');
const polymarket = require('../polymarket/contracts');
const yieldVenues = require('../yield/venues');
const launchpads = require('../services/launchpads');
const memeRouterParams = require('../trade/memeRouterParams');
const privateSend = require('../trade/privateSend');
const networks = require('../trade/networks');
const TRADE_ROUTER_SWAP = ethers.id('swap((address,address,uint256,uint256,address,address,bytes,uint256))').slice(0, 10);
const solanaOrders = require('../trade/solanaOrderProgram');
const { ZEROEX: ZEROEX_REGISTRY } = require('../trade/dexBudgetParams'); // 0x's Settler registry (the same on every chain)
const memeBudgetParams = require('../trade/memeBudgetParams');
const asterCore = require('../../public/aster-core');
const dexBudgetParams = require('../trade/dexBudgetParams');

/**
 * Each budgets contract's quote assets by chain id, { meme: { address: { symbol, decimals } }, dex: … }, as
 * src/trade/memeBudgets.js and src/trade/dexBudgets.js quotesOf() list them: the signing guard converts the limits you
 * typed into their units (audit GD-8).
 */
function budgetQuotes() {
  const out = {};
  const put = (chainId, kind, address, symbol, decimals) => { if (isAddr(address) && !/^0x0{40}$/.test(address)) ((out[chainId] ||= {})[kind] ||= {})[lower(address)] = { symbol, decimals }; };
  for (const [chain, p] of Object.entries(memeBudgetParams.PARAMS)) {
    put(p.chainId, 'meme', p.wrapped, chain === 'bsc' ? 'WBNB' : 'WETH', 18);
    put(p.chainId, 'meme', p.virtualToken, 'VIRTUAL', 18);
  }
  for (const [chain, p] of Object.entries(dexBudgetParams.PARAMS)) {
    put(p.chainId, 'dex', p.wrapped, chain === 'bsc' ? 'WBNB' : 'WETH', 18);
    (p.stableQuotes || []).forEach((a, i) => { const s = dexBudgetParams.STABLES[chain]?.[i]; if (s) put(p.chainId, 'dex', a, s[0], s[1]); });
  }
  return out;
}

const MERKL_DISTRIBUTOR = '0x3ef3d8ba38ebe18db133cec108f4d14ce00dd9ae'; // src/services/claims.js MERKL.distributor
const HL_AGENT_NAME = 'rektbull-auto'; // src/hyperliquid/auto.js AGENT_NAME
const ASTER_USER_CHAIN = 56; // Aster's user-signed requests are on BNB Chain's id (public/aster-core.js)
const SOLANA_MEMO = ['MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', 'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo'];
const RELAY_SOLANA_DEPOSITORY = crosschain.RELAY_SOLANA_DEPOSITORY;

const isAddr = a => /^0x[0-9a-fA-F]{40}$/.test(String(a || ''));
const lower = a => String(a).toLowerCase();
const chainIdOf = name => EVM[name]?.chainId || null;

/** CRYPTO_DEPOSIT_XPUB as the pages get it: only once it checks out as the public key (never an xprv), else none. */
function publicXpub(value) {
  if (!value) return null;
  try { return require('../payments/depositAddress').parseXpub(value).extendedKey; } catch { return null; }
}

function build(e = env) {
  const evm = {};
  const at = id => (evm[id] ||= { contracts: {}, spenders: {} });
  const contract = (id, addr, name, kind) => { if (id && isAddr(addr)) at(id).contracts[lower(addr)] = { name, kind }; };
  const spender = (id, addr, name, flags = {}) => { if (id && isAddr(addr)) at(id).spenders[lower(addr)] = { name, ...flags }; };
  const everyChain = [...new Set(Object.values(EVM).map(c => c.chainId))];

  // 0x: AllowanceHolder, the only 0x contract a wallet is asked to call or approve (src/trade/calls.js).
  for (const c of Object.values(TRADE_CHAINS)) {
    contract(c.chainId, c.allowanceHolder, '0x AllowanceHolder', 'zeroex');
    spender(c.chainId, c.allowanceHolder, '0x AllowanceHolder');
  }
  // Cross-chain: Relay's Depository and LI.FI's Diamond, the only contracts a cross-chain quote may call (src/trade/crosschain.js), on every chain they run on.
  for (const id of everyChain) {
    contract(id, crosschain.RELAY_DEPOSITORY, 'Relay Depository', 'relay');
    spender(id, crosschain.RELAY_DEPOSITORY, 'Relay Depository');
    contract(id, crosschain.LIFI_DIAMOND, 'LI.FI', 'lifi');
    spender(id, crosschain.LIFI_DIAMOND, 'LI.FI');
  }
  // CoW Swap: approvals only to its vault relayer; the settlement contract for an onchain cancel.
  for (const chain of Object.keys(cow.CHAINS)) {
    contract(chainIdOf(chain), cow.SETTLEMENT, 'CoW Protocol settlement', 'cow');
    spender(chainIdOf(chain), cow.VAULT_RELAYER, 'CoW Protocol vault relayer', { cow: true });
  }
  // Claims: Merkl's Distributor (the same address on every chain it runs on).
  for (const chain of WALLET_EVM) contract(chainIdOf(chain), MERKL_DISTRIBUTOR, 'Merkl Distributor', 'merkl');
  // GMX v2 on Arbitrum (src/gmx/constants.js).
  contract(gmx.CHAIN_ID, gmx.ADDRESSES.exchangeRouter, 'GMX ExchangeRouter', 'gmx');
  // GMX's SubaccountRouter: adding and removing an automatic-trading key (src/gmx/subaccount.js, auto.js approval()).
  contract(gmx.CHAIN_ID, gmxSubaccount.SUBACCOUNT_ROUTER, 'GMX SubaccountRouter', 'gmx_subaccount');
  spender(gmx.CHAIN_ID, gmx.ADDRESSES.router, 'GMX Router', { gmx: true }); // held to what the page registered (audit GD-9)
  // Launchpads: four.meme's TokenManager on BNB Chain, Virtuals' bonding contracts on Base.
  contract(56, launchpads.FOURMEME.tokenManager, 'four.meme TokenManager', 'fourmeme');
  spender(56, launchpads.FOURMEME.tokenManager, 'four.meme TokenManager');
  contract(8453, launchpads.ADDR.bonding, 'Virtuals bonding', 'virtuals');
  contract(8453, launchpads.ADDR.bondingV5, 'Virtuals bonding (v5)', 'virtuals');
  spender(8453, launchpads.ADDR.frouter, 'Virtuals router');
  spender(8453, launchpads.ADDR.frouterV3, 'Virtuals router (v3)');
  // Yield venues (src/yield/venues.js) and the Yield Router (YIELD_ROUTERS).
  for (const v of yieldVenues.VENUES) {
    const id = chainIdOf(v.chain);
    if (v.kind === 'aave') { contract(id, v.pool, v.name, 'aave'); spender(id, v.pool, v.name); }
    if (v.kind === 'comet') { contract(id, v.comet, v.name, 'comet'); spender(id, v.comet, v.name); }
    if (v.kind === 'spark') { contract(id, v.vault, v.name, 'erc4626'); spender(id, v.vault, v.name); }
  }
  for (const [chain, addr] of Object.entries(e.yieldRouters || {})) {
    contract(chainIdOf(chain), addr, 'RektBull Yield Router', 'yield_router');
    spender(chainIdOf(chain), addr, 'RektBull Yield Router', { unlimited: true, operator: true });
  }
  // Wrapped native coins (deposit() to wrap, for the Meme Router's buys).
  for (const [chain, p] of Object.entries(memeRouterParams.PARAMS)) contract(p.chainId || chainIdOf(chain), p.wrapped, 'Wrapped native coin', 'wrapped');
  // RektBull's own contracts: the Meme Router, meme budgets and DEX budgets (addresses are settings, by chain name).
  for (const [chain, addr] of Object.entries(e.memeRouters || {})) {
    contract(chainIdOf(chain), addr, 'RektBull Meme Router', 'meme_router');
    spender(chainIdOf(chain), addr, 'RektBull Meme Router', { unlimited: true });
  }
  for (const [chain, addr] of Object.entries(e.memeBudgets || {})) {
    contract(chainIdOf(chain), addr, 'RektBull meme budgets', 'meme_budgets');
    spender(chainIdOf(chain), addr, 'RektBull meme budgets', { unlimited: true });
  }
  for (const [chain, addr] of Object.entries(e.dexBudgets || {})) {
    contract(chainIdOf(chain), addr, 'RektBull DEX budgets', 'dex_budgets');
    spender(chainIdOf(chain), addr, 'RektBull DEX budgets', { unlimited: true });
  }
  // Automatic trading (src/trade/networks.js): the Trade Router, Coinbase's Spend Permission Manager, the Safe module.
  const delegations = {};
  for (const id of networks.chainIds()) {
    let n;
    try { n = networks.network(id); } catch { continue; }
    contract(id, n.router, 'RektBull Trade Router', 'trade_router');
    spender(id, n.router, 'RektBull Trade Router');
    contract(id, n.spendPermissionManager, 'Coinbase Spend Permission Manager', 'spend_permissions');
    contract(id, n.safeModule, 'RektBull Safe Module', 'safe_module');
    // "Stop all automatic trading" moves the wallet's nonce on here, ending its Trade Router delegations (TS2-1).
    contract(id, n.mm.NonceEnforcer, 'MetaMask NonceEnforcer', 'mm_nonce');
    delegations[id] = {
      manager: lower(n.delegationManager), router: n.router,
      redeemer: lower(n.mm.RedeemerEnforcer), targets: lower(n.mm.AllowedTargetsEnforcer), methods: lower(n.mm.AllowedMethodsEnforcer),
      nonce: lower(n.mm.NonceEnforcer), timestamp: lower(n.mm.TimestampEnforcer),
      swap: TRADE_ROUTER_SWAP, maxDays: 30, // as src/trade/permissions.js (its SWAP_SELECTOR, MAX_DAYS; test/signingGuard.test.js holds them equal)
    };
  }
  // Polymarket on Polygon (src/polymarket/contracts.js).
  const C = polymarket.C, pm = polymarket.CHAIN_ID;
  for (const x of [C.exchangeV2, C.exchangeCtf, C.exchangeNegRisk]) spender(pm, x, 'Polymarket exchange', { unlimited: true, operator: true });
  spender(pm, C.negRiskAdapter, 'Polymarket Neg Risk Adapter', { unlimited: true, operator: true });
  spender(pm, C.router, 'Polymarket Router', { operator: true });
  spender(pm, C.ctfCollateralAdapter, 'Polymarket CTF collateral adapter', { operator: true });
  spender(pm, C.negRiskCtfCollateralAdapter, 'Polymarket Neg Risk collateral adapter', { operator: true });
  spender(pm, C.collateralOnramp, 'Polymarket CollateralOnramp');
  spender(pm, C.collateralOfframp, 'Polymarket CollateralOfframp');
  contract(pm, C.collateralOnramp, 'Polymarket CollateralOnramp', 'pm_ramp');
  contract(pm, C.collateralOfframp, 'Polymarket CollateralOfframp', 'pm_ramp');
  contract(pm, C.router, 'Polymarket Router', 'pm_redeem');
  for (const x of [C.negRiskAdapter, C.ctfCollateralAdapter, C.negRiskCtfCollateralAdapter]) contract(pm, x, 'Polymarket adapter', 'pm_redeem');

  const evmPayees = {};
  for (const [name, addr] of [
    ['RektBull swap fee wallet', e.swapFeeWalletEvm], ['RektBull claim fee wallet', e.claimFeeWalletEvm],
    ['RektBull yield fee wallet', e.yieldFeeWalletEvm], ['RektBull Polymarket fee wallet', e.polymarketFeeWallet],
    ['RektBull treasury', e.topupTreasuryEvm], ['RektBull x402 treasury', e.x402PayTo],
  ]) if (isAddr(addr)) evmPayees[lower(addr)] = name;

  const hlMax = Math.max(e.hlBuilderFeeTenthsBps, e.hlProposalFeeTenthsBps, e.hlAutoFeeTenthsBps, e.hlAutoProfitCloseFeeTenthsBps);
  const asterMax = Math.max(...[e.asterBuilderFeeRate, e.asterAutoFeeRate, e.asterAutoProfitCloseFeeRate].map(Number).filter(Number.isFinite), 0);
  const typed = {
    // CoW's order terms (audit GD-5): its bases per chain (the side that isn't the coin you typed), how long an order may
    // stay open, RektBull's app code, its partner fee's most and its fee wallet.
    cow: {
      settlement: lower(cow.SETTLEMENT), appCode: e.cowAppCode, maxValidSeconds: e.cowOrderValidSeconds + 120,
      maxFeeBps: Math.min(e.swapFeeBps, cow.MAX_PARTNER_FEE_BPS), feeWallet: isAddr(e.swapFeeWalletEvm) ? lower(e.swapFeeWalletEvm) : null,
      bases: Object.fromEntries(Object.keys(cow.CHAINS).map(c => [chainIdOf(c), Object.fromEntries(Object.entries(TRADE_CHAINS[c].bases).map(([k, b]) => [k, lower(b.address)]))])),
    },
    memeExecutor: isAddr(e.memeOrdersExecutor) ? lower(e.memeOrdersExecutor) : null,
    memeRouters: Object.fromEntries(Object.entries(e.memeRouters || {}).filter(([c, a]) => chainIdOf(c) && isAddr(a)).map(([c, a]) => [chainIdOf(c), lower(a)])),
    sessionKey: isAddr(e.sessionKeyAddress) ? lower(e.sessionKeyAddress) : null,
    delegations,
    // An automatic key's most days (audit GD-7), and Aster's IP lock for it: RektBull's outbound address, public here.
    hl: { builder: e.hlBuilderAddress || null, maxFeeTenthsBps: hlMax, agentName: HL_AGENT_NAME, maxAutoDays: 30 },
    aster: { builder: e.asterBuilderAddress || null, maxFeeRate: asterMax, userChainId: ASTER_USER_CHAIN, ipWhitelist: e.asterAgentIpWhitelist || null, maxAutoDays: asterCore.MAX_AUTO_DAYS },
    polymarket: {
      chainId: pm, exchanges: [C.exchangeV2, C.exchangeCtf, C.exchangeNegRisk].map(lower),
      sessionKey: e.polymarketSessionAddress || null,
      builders: [e.polymarketBuilderCode, e.polymarketAiBuilderCode].filter(Boolean),
    },
  };

  const solana = {
    programs: Object.fromEntries([
      ['11111111111111111111111111111111', 'System'], ['ComputeBudget111111111111111111111111111111', 'Compute Budget'],
      ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'Token'], ['TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', 'Token-2022'],
      ['ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', 'Associated Token Account'],
      ...SOLANA_MEMO.map(m => [m, 'Memo']),
      [solanaOrders.P.pumpFun, 'pump.fun'], [solanaOrders.P.pumpAmm, 'PumpSwap'], [solanaOrders.P.jupiter, 'Jupiter'],
      [RELAY_SOLANA_DEPOSITORY, 'Relay Depository'],
      ...(e.solanaOrdersProgramId ? [[e.solanaOrdersProgramId, 'RektBull order program']] : []),
    ]),
    // The venues whose instructions the guard reads itself (audit GD-4): Jupiter's swaps, pump.fun's and PumpSwap's volume accounts.
    venues: { jupiter: solanaOrders.P.jupiter, pumpFun: solanaOrders.P.pumpFun, pumpAmm: solanaOrders.P.pumpAmm },
    orderProgram: e.solanaOrdersProgramId || null,
    executor: e.solanaOrdersExecutor || null,
    checker: e.solanaBudgetsChecker || null,
    payees: [...new Set([e.swapFeeWalletSolana, e.topupTreasurySolana, e.solanaOrdersFeeWallet].filter(Boolean))],
    // The Trade desk's fee wallet and most rate (src/trade/solana.js solanaFee): a transfer to it is held to that rate
    // of the trade it pays for (audit GD-10).
    feeWallet: e.swapFeeWalletSolana || null, maxFeeBps: Math.min(e.swapFeeBps, 100),
    // The user's own tip on a trade they sign (trade/privateSend.js userTips): only to Jito's and Helius Sender's fixed
    // tip accounts, each at most the cap, at most one per route, and only on a trade the Trade desk signs with your tip.
    tips: { routes: { jito: privateSend.JITO_TIP_ACCOUNTS, sender: privateSend.SENDER_TIP_ACCOUNTS }, maxLamports: privateSend.USER_TIP_MAX_LAMPORTS },
    // The most priority fee (compute unit price × limit) a transaction the user signs may pay: RektBull's own cap.
    priorityMaxLamports: String(require('../trade/solana').PRIORITY_CAP_LAMPORTS),
  };

  // The most network fee a transaction the page sends may allow, per chain, in its native coin's wei (audit GD-12):
  // its gas limit (3,000,000 when the page sets none) times its most fee per gas. Far above any trade's real cost.
  const ETHER = 10n ** 18n, milli = n => String(BigInt(n) * ETHER / 1000n);
  const GAS_CAPS = { 1: milli(250), 56: milli(100), 137: milli(100_000), 999: milli(2000), 43114: milli(2000), 143: milli(200_000), 5042: milli(50_000) };
  for (const id of Object.keys(evm)) evm[id].gasCapWei = GAS_CAPS[id] || milli(20); // ETH on the L2s (Base, Arbitrum, Optimism, Unichain, Robinhood Chain)

  return {
    v: 1,
    evm,
    evmPayees,
    zeroex: { registry: ZEROEX_REGISTRY.registry, feature: ZEROEX_REGISTRY.settlerFeature }, // 0x's Settler registry: confirmSettlers in public/guard.js
    xpub: publicXpub(e.depositXpub), // only a checked extended public key is ever published
    signIn: { domain: e.siweDomain, uri: e.siweUri }, // src/auth/siwe.js, siws.js
    budgets: { executor: isAddr(e.memeBudgetsExecutor) ? lower(e.memeBudgetsExecutor) : null, checker: isAddr(e.dexBudgetsChecker) ? lower(e.dexBudgetsChecker) : null, quotes: budgetQuotes() },
    gmx: {
      orderVault: lower(gmx.ADDRESSES.orderVault), uiFeeReceiver: e.gmxUiFeeReceiver || null,
      // The tokens the page approves to GMX's Router: collateral, and WETH for an automatic key's gas.
      tokens: { usdc: { address: lower(gmx.ADDRESSES.usdc), decimals: gmx.USDC_DECIMALS }, weth: { address: lower(gmx.ADDRESSES.weth), decimals: 18 } },
      // What an automatic-trading key may be given at most (src/gmx/subaccount.js GRANT_CAPS): wei and seconds as strings.
      subaccount: {
        maxFloatWei: String(BigInt(Math.round(gmxSubaccount.GRANT_CAPS.maxFloatEth * 1e6)) * 10n ** 12n),
        maxTopUpWei: String(BigInt(Math.round(gmxSubaccount.GRANT_CAPS.maxTopUpEth * 1e6)) * 10n ** 12n),
        maxSeconds: gmxSubaccount.GRANT_CAPS.maxDays * 86400, maxCount: gmxSubaccount.GRANT_CAPS.maxCount,
      },
    },
    feeWallets: { swap: isAddr(e.swapFeeWalletEvm) ? lower(e.swapFeeWalletEvm) : null },
    // LI.FI: the reviewed bridges' functions, its fee step and the fees it may pay (src/trade/lifiFacets.js; GD-1, GD-2).
    lifi: {
      functions: lifiFacets.functions(ethers, e.lifiBridges), feeForwarder: lifiFacets.FEE_FORWARDER, lifiFeeWallet: lifiFacets.LIFI_FEE_WALLET,
      maxLifiFeeBps: lifiFacets.LIFI_MAX_FEE_BPS, feeWallet: isAddr(e.swapFeeWalletEvm) ? lower(e.swapFeeWalletEvm) : null,
      feeBps: e.crosschainFeeBps, integrator: e.lifiIntegrator,
    },
    typed,
    solana,
  };
}

/** The script the pages load before guard.js: the pins as a frozen global. */
const script = (e = env) => `window.RB_PINS = Object.freeze(${JSON.stringify(build(e))});\n`;

module.exports = { build, script, MERKL_DISTRIBUTOR, HL_AGENT_NAME };
