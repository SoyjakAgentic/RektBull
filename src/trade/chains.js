/**
 * Chains RektBull trades on when the user signs each trade: Base, Ethereum and
 * Arbitrum (milestone 4), and BNB Chain (Launches phase 3); Solana has its own module (trade/solana.js). Automatic trading has
 * its own list (trade/networks.js), one Trade Router per chain.
 *
 * Every 0x trade goes through 0x's AllowanceHolder: a quote naming any other
 * contract, or an approval to any other spender, is refused (trade/calls.js).
 */
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

const TRADE_CHAINS = {
  base: {
    chainId: 8453,
    label: 'Base',
    allowanceHolder: '0x0000000000001ff3684f28c67538d4d072c22734',
    explorerTx: hash => `https://basescan.org/tx/${hash}`,
    bases: {
      USDC: { address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', decimals: 6, usd: 1 },
      ETH: { address: NATIVE, decimals: 18, priceId: 'coingecko:ethereum' },
      WETH: { address: '0x4200000000000000000000000000000000000006', decimals: 18, priceId: 'coingecko:ethereum' },
    },
    defaultBase: 'USDC',
  },
  ethereum: {
    chainId: 1,
    label: 'Ethereum',
    allowanceHolder: '0x0000000000001ff3684f28c67538d4d072c22734',
    explorerTx: hash => `https://etherscan.io/tx/${hash}`,
    bases: {
      USDC: { address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 6, usd: 1 },
      ETH: { address: NATIVE, decimals: 18, priceId: 'coingecko:ethereum' },
      WETH: { address: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', decimals: 18, priceId: 'coingecko:ethereum' },
    },
    defaultBase: 'USDC',
  },
  arbitrum: {
    chainId: 42161,
    label: 'Arbitrum',
    allowanceHolder: '0x0000000000001ff3684f28c67538d4d072c22734',
    explorerTx: hash => `https://arbiscan.io/tx/${hash}`,
    bases: {
      USDC: { address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', decimals: 6, usd: 1 },
      ETH: { address: NATIVE, decimals: 18, priceId: 'coingecko:ethereum' },
      WETH: { address: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', decimals: 18, priceId: 'coingecko:ethereum' },
    },
    defaultBase: 'USDC',
  },
  // BNB Chain (Launches phase 3): 0x's AllowanceHolder is at the same address (its code checked onchain,
  // 11 November 2026). Both stablecoins here use 18 decimals. Approve-each trading only: no Trade Router.
  bsc: {
    chainId: 56,
    label: 'BNB Chain',
    allowanceHolder: '0x0000000000001ff3684f28c67538d4d072c22734',
    explorerTx: hash => `https://bscscan.com/tx/${hash}`,
    bases: {
      USDT: { address: '0x55d398326f99059ff775485246999027b3197955', decimals: 18, usd: 1 },
      USDC: { address: '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', decimals: 18, usd: 1 },
      BNB: { address: NATIVE, decimals: 18, priceId: 'coingecko:binancecoin' },
      WBNB: { address: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c', decimals: 18, priceId: 'coingecko:binancecoin' },
    },
    defaultBase: 'USDT',
  },
  // ── Added by measured DEX volume (docs/CHAINS.md, 30 November 2026), largest first. On each, 0x's
  // AllowanceHolder is at the same address with the same code as on Base (keccak of its code compared onchain),
  // and every base below was read onchain (symbol and decimals). Approve-each trading only: no Trade Router.
  // Robinhood Chain: its dollar is Paxos's USDG (Relay's listing; no USDC there yet).
  robinhood: {
    chainId: 4663,
    label: 'Robinhood Chain',
    allowanceHolder: '0x0000000000001ff3684f28c67538d4d072c22734',
    explorerTx: hash => `https://robin.etherscan.io/tx/${hash}`,
    bases: {
      USDG: { address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', decimals: 6, usd: 1 },
      ETH: { address: NATIVE, decimals: 18, priceId: 'coingecko:ethereum' },
      WETH: { address: '0x0bd7d308f8e1639fab988df18a8011f41eacad73', decimals: 18, priceId: 'coingecko:ethereum' },
    },
    defaultBase: 'USDG',
  },
  // Polygon.
  polygon: {
    chainId: 137,
    label: 'Polygon',
    allowanceHolder: '0x0000000000001ff3684f28c67538d4d072c22734',
    explorerTx: hash => `https://polygonscan.com/tx/${hash}`,
    bases: {
      USDC: { address: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', decimals: 6, usd: 1 },
      USDT: { address: '0xc2132d05d31c914a87c6611c10748aeb04b58e8f', decimals: 6, usd: 1 },
      POL: { address: NATIVE, decimals: 18, priceId: 'coingecko:polygon-ecosystem-token' },
      WPOL: { address: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270', decimals: 18, priceId: 'coingecko:polygon-ecosystem-token' },
    },
    defaultBase: 'USDC',
  },
  // HyperEVM (Hyperliquid's EVM chain, not its order book: perps are on the Perps page).
  hyperevm: {
    chainId: 999,
    label: 'HyperEVM',
    allowanceHolder: '0x0000000000001ff3684f28c67538d4d072c22734',
    explorerTx: hash => `https://hyperevmscan.io/tx/${hash}`,
    bases: {
      USDC: { address: '0xb88339cb7199b77e23db6e890353e22632ba630f', decimals: 6, usd: 1 },
      USDT0: { address: '0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb', decimals: 6, usd: 1 },
      HYPE: { address: NATIVE, decimals: 18, priceId: 'coingecko:hyperliquid' },
      WHYPE: { address: '0x5555555555555555555555555555555555555555', decimals: 18, priceId: 'coingecko:hyperliquid' },
    },
    defaultBase: 'USDC',
  },
  // Avalanche C-Chain.
  avalanche: {
    chainId: 43114,
    label: 'Avalanche',
    allowanceHolder: '0x0000000000001ff3684f28c67538d4d072c22734',
    explorerTx: hash => `https://snowtrace.io/tx/${hash}`,
    bases: {
      USDC: { address: '0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e', decimals: 6, usd: 1 },
      USDT: { address: '0x9702230a8ea53601f5cd2dc00fdbc13d4df4a8c7', decimals: 6, usd: 1 },
      AVAX: { address: NATIVE, decimals: 18, priceId: 'coingecko:avalanche-2' },
      WAVAX: { address: '0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7', decimals: 18, priceId: 'coingecko:avalanche-2' },
    },
    defaultBase: 'USDC',
  },
  // Monad.
  monad: {
    chainId: 143,
    label: 'Monad',
    allowanceHolder: '0x0000000000001ff3684f28c67538d4d072c22734',
    explorerTx: hash => `https://monadscan.com/tx/${hash}`,
    bases: {
      USDC: { address: '0x754704bc059f8c67012fed69bc8a327a5aafb603', decimals: 6, usd: 1 },
      USDT0: { address: '0xe7cd86e13ac4309349f30b3435a9d337750fc82d', decimals: 6, usd: 1 },
      MON: { address: NATIVE, decimals: 18, priceId: 'coingecko:monad' },
      WMON: { address: '0x3bd359c1119da7da1d913d1c4d2b7c461115433a', decimals: 18, priceId: 'coingecko:monad' },
    },
    defaultBase: 'USDC',
  },
  // Arc (Circle): its native coin is USDC, which pays the gas; trades use its ERC-20 side, 0x3600…0000 (6 decimals).
  arc: {
    chainId: 5042,
    label: 'Arc',
    allowanceHolder: '0x0000000000001ff3684f28c67538d4d072c22734',
    explorerTx: hash => `https://arc.etherscan.io/tx/${hash}`,
    bases: {
      USDC: { address: '0x3600000000000000000000000000000000000000', decimals: 6, usd: 1 },
    },
    defaultBase: 'USDC',
  },
  // Optimism.
  optimism: {
    chainId: 10,
    label: 'Optimism',
    allowanceHolder: '0x0000000000001ff3684f28c67538d4d072c22734',
    explorerTx: hash => `https://optimistic.etherscan.io/tx/${hash}`,
    bases: {
      USDC: { address: '0x0b2c639c533813f4aa9d7837caf62653d097ff85', decimals: 6, usd: 1 },
      USDT: { address: '0x94b008aa00579c1307b0ef2c499ad98a8ce58e58', decimals: 6, usd: 1 },
      ETH: { address: NATIVE, decimals: 18, priceId: 'coingecko:ethereum' },
      WETH: { address: '0x4200000000000000000000000000000000000006', decimals: 18, priceId: 'coingecko:ethereum' },
    },
    defaultBase: 'USDC',
  },
  // Unichain.
  unichain: {
    chainId: 130,
    label: 'Unichain',
    allowanceHolder: '0x0000000000001ff3684f28c67538d4d072c22734',
    explorerTx: hash => `https://uniscan.xyz/tx/${hash}`,
    bases: {
      USDC: { address: '0x078d782b760474a361dda0af3839290b0ef57ad6', decimals: 6, usd: 1 },
      ETH: { address: NATIVE, decimals: 18, priceId: 'coingecko:ethereum' },
      WETH: { address: '0x4200000000000000000000000000000000000006', decimals: 18, priceId: 'coingecko:ethereum' },
    },
    defaultBase: 'USDC',
  },
};

function tradeChain(name) {
  const c = TRADE_CHAINS[String(name || '').toLowerCase()];
  if (!c) throw Object.assign(new Error(`trading is available on: ${Object.keys(TRADE_CHAINS).join(', ')}`), { status: 400 });
  return c;
}

module.exports = { TRADE_CHAINS, tradeChain, NATIVE };
