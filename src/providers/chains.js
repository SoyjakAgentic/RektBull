/**
 * The chains RektBull reads, and the RPC endpoints for each.
 *
 * RPC_URLS_<CHAIN> lists your own endpoints (comma-separated, e.g. an
 * Alchemy free-plan URL first). The public endpoint after them is the last
 * resort: free and keyless, but rate-limited and not for heavy use.
 * `blockscout` is the chain's public Blockscout explorer, used keyless as the
 * explorer of last resort (providers/explorer.js).
 */
const EVM = {
  ethereum: { chainId: 1, goplus: '1', dexscreener: 'ethereum', blockscout: 'eth.blockscout.com', publicRpc: 'https://ethereum-rpc.publicnode.com', probe: '50000000000000000', probeLabel: '0.05 ETH' },
  base:     { chainId: 8453, goplus: '8453', dexscreener: 'base', blockscout: 'base.blockscout.com', publicRpc: 'https://mainnet.base.org', probe: '50000000000000000', probeLabel: '0.05 ETH' },
  arbitrum: { chainId: 42161, goplus: '42161', dexscreener: 'arbitrum', blockscout: 'arbitrum.blockscout.com', publicRpc: 'https://arb1.arbitrum.io/rpc', probe: '50000000000000000', probeLabel: '0.05 ETH' },
  optimism: { chainId: 10, goplus: '10', dexscreener: 'optimism', blockscout: 'optimism.blockscout.com', publicRpc: 'https://mainnet.optimism.io', probe: '50000000000000000', probeLabel: '0.05 ETH' },
  polygon:  { chainId: 137, goplus: '137', dexscreener: 'polygon', blockscout: 'polygon.blockscout.com', publicRpc: 'https://polygon-bor-rpc.publicnode.com', probe: '200000000000000000000', probeLabel: '200 POL' },
  bsc:      { chainId: 56, goplus: '56', dexscreener: 'bsc', publicRpc: 'https://bsc-dataseed.bnbchain.org', probe: '200000000000000000', probeLabel: '0.2 BNB' },
  // Trade desk chains added by measured DEX volume (docs/CHAINS.md, 30 November 2026). tradeOnly: read for token
  // checks and trades, not by the wallet-wide scans (checkup, portfolio, approvals, claims), which stay on the six above.
  robinhood: { chainId: 4663, goplus: '4663', dexscreener: 'robinhood', publicRpc: 'https://rpc.mainnet.chain.robinhood.com', probe: '50000000000000000', probeLabel: '0.05 ETH', tradeOnly: true },
  hyperevm:  { chainId: 999, dexscreener: 'hyperevm', publicRpc: 'https://rpc.hyperliquid.xyz/evm', probe: '1500000000000000000', probeLabel: '1.5 HYPE', tradeOnly: true }, // GoPlus doesn't cover HyperEVM
  avalanche: { chainId: 43114, goplus: '43114', dexscreener: 'avalanche', publicRpc: 'https://api.avax.network/ext/bc/C/rpc', probe: '15000000000000000000', probeLabel: '15 AVAX', tradeOnly: true },
  monad:     { chainId: 143, goplus: '143', dexscreener: 'monad', publicRpc: 'https://rpc.monad.xyz', probe: '10000000000000000000000', probeLabel: '10,000 MON', tradeOnly: true },
  arc:       { chainId: 5042, goplus: '5042', dexscreener: 'arc', publicRpc: 'https://rpc.mainnet.arc.io', probe: '100000000000000000000', probeLabel: '100 USDC', tradeOnly: true }, // Arc's native coin is USDC (18 decimals)
  unichain:  { chainId: 130, goplus: '130', dexscreener: 'unichain', blockscout: 'unichain.blockscout.com', publicRpc: 'https://mainnet.unichain.org', probe: '50000000000000000', probeLabel: '0.05 ETH', tradeOnly: true },
};

// The chains a wallet-wide scan reads (the free checkup, portfolio, approvals, claims): free data plans first.
const WALLET_EVM = Object.keys(EVM).filter(c => !EVM[c].tradeOnly);

const SOLANA = { dexscreener: 'solana', publicRpc: 'https://api.mainnet-beta.solana.com' };

const ALL = [...Object.keys(EVM), 'solana'];

// Chains read only for trading permissions (not token checks): testnets.
const EXTRA_RPC = { 'base-sepolia': 'https://sepolia.base.org' };

// Event logs (eth_getLogs): the public endpoints above refuse them (Base's answers "request limit
// reached", BNB Chain's "limit exceeded"); publicnode's keyless ones answer small ranges (checked
// 13 November 2026). Your own RPC_URLS_<CHAIN> are asked first, as for every call.
const LOGS_RPC = { base: 'https://base-rpc.publicnode.com', bsc: 'https://bsc-rpc.publicnode.com', ethereum: 'https://ethereum-rpc.publicnode.com', arbitrum: 'https://arbitrum-one-rpc.publicnode.com' };

// Logs filtered only by topics, with no contract address (the wallet tracker: any token's Transfer to
// or from a followed wallet): publicnode refuses those ("Please specify an address"), and so do Base's
// and BNB Chain's own endpoints; these keyless ones answered them on 13 November 2026.
const TOPIC_LOGS_RPC = {
  base: ['https://base.drpc.org', 'https://1rpc.io/base', 'https://base-pokt.nodies.app'],
  bsc: ['https://bsc.drpc.org', 'https://1rpc.io/bnb', 'https://bsc.blockrazor.xyz'], // blockrazor: 10 wallets a query at most
  ethereum: ['https://eth.drpc.org', 'https://eth-pokt.nodies.app', 'https://rpc.mevblocker.io'],
  arbitrum: ['https://arb1.arbitrum.io/rpc', 'https://arbitrum.drpc.org'],
};

/** The environment's own endpoints for a chain (RPC_URLS_<CHAIN>), without the public fallback. */
function ownRpcUrls(chain) {
  return String(process.env[`RPC_URLS_${chain.toUpperCase().replace(/-/g, '_')}`] || '').split(',').map(s => s.trim()).filter(Boolean);
}
function rpcUrls(chain) {
  const pub = chain === 'solana' ? SOLANA.publicRpc : EVM[chain]?.publicRpc || EXTRA_RPC[chain];
  return [...ownRpcUrls(chain), ...(pub ? [pub] : [])];
}

/** Where to ask for event logs: your own endpoints, then a keyless one that answers them. */
function logsRpcUrls(chain) {
  const own = String(process.env[`RPC_URLS_${chain.toUpperCase().replace(/-/g, '_')}`] || '').split(',').map(s => s.trim()).filter(Boolean);
  return [...new Set([...own, ...(LOGS_RPC[chain] ? [LOGS_RPC[chain]] : rpcUrls(chain).slice(own.length))])];
}

/** Where to ask for logs filtered by topics alone: your own endpoints, then keyless ones that answer them. */
function topicLogsRpcUrls(chain) {
  const own = String(process.env[`RPC_URLS_${chain.toUpperCase().replace(/-/g, '_')}`] || '').split(',').map(s => s.trim()).filter(Boolean);
  return [...new Set([...own, ...(TOPIC_LOGS_RPC[chain] || [])])];
}

module.exports = { EVM, WALLET_EVM, SOLANA, ALL, rpcUrls, ownRpcUrls, logsRpcUrls, topicLogsRpcUrls, LOGS_RPC, TOPIC_LOGS_RPC };
