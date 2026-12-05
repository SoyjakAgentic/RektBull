# Trade desk chains: chosen by measured volume

The Trade desk trades through 0x's Swap API (AllowanceHolder) on every EVM chain it offers, with the same checks and
the same 1% fee (`SWAP_FEE_BPS`) on each: the token check, the bundle check for young tokens, the tax limit, the
sale straight back, and the wallet signs every trade. Code: `src/trade/chains.js` (each chain's AllowanceHolder and
bases), `src/providers/chains.js` (what token checks read), `src/trade/fees.js` (protected sending),
`public/common.js` (`ADDABLE`, offered to a wallet that doesn't know the chain).

## How the chains were chosen (30 November 2026)

1. **0x's Swap API v2 chains** (docs.0x.org, supported chains): 23 EVM chains.
2. **Measured volume:** each chain's DEX volume over 30 days, from DefiLlama (`/overview/dexs/{chain}`), counting
   swaps only. Taken out: Polymarket on Polygon (prediction markets, not swaps), and on HyperEVM Hyperliquid's own
   order book and Unit (HyperCore, not the EVM chain) and its prediction markets.
3. **0x's AllowanceHolder checked onchain** on each: the code at `0x0000000000001ff3684f28c67538d4d072c22734`
   has the same keccak hash as on Base (`0x99f5e8ed…`), including where 0x's contracts page lists no address
   (Robinhood Chain, HyperEVM, Arc).
4. **Every base read onchain** (symbol and decimals), with the addresses from Relay's chain list and DexScreener's
   deepest pairs.

| Chain | 30-day swap volume | GoPlus | Explorer (verified source) | Added |
|---|---|---|---|---|
| Robinhood Chain (4663) | about $17.4B | yes | Etherscan (key) | yes |
| Polygon (137) | about $2.9B | yes | Etherscan (key) | yes |
| HyperEVM (999) | about $2.8B | **no** | Etherscan (key) | yes |
| Avalanche (43114) | about $1.9B | yes | Etherscan (key) | yes |
| Monad (143) | about $1.0B | yes | Etherscan (key) | yes |
| Elysium (99901) | about $0.75B (a third launchpads) | no | none | **not yet** |
| Arc (5042) | about $0.58B | yes | Etherscan (key) | yes |
| Optimism (10) | about $0.55B | yes | Etherscan (key), public Blockscout | yes |
| Unichain (130) | about $0.44B | yes | Etherscan (key), public Blockscout | yes |

Below $0.4B a month (Ink, Plasma, Mantle, Sonic, Berachain, Linea, Scroll, World Chain, Abstract, Tempo): not added.
**Elysium** is held back: neither GoPlus nor an explorer RektBull reads covers it, so its token check would be
the 0x sale test alone. It's worth adding once one of them does.

## What's different per chain

- **Bases.** Robinhood Chain's dollar is Paxos's USDG (no USDC there yet). Arc's native coin is USDC, which also
  pays the gas: trades use its ERC-20 side, `0x3600…0000`, with 6 decimals. HyperEVM and Monad offer USDT0.
- **Token checks.** HyperEVM has no GoPlus: its check is the 0x sale test, the explorer's verified source and the
  contract read over RPC; a token whose sale couldn't be tested is refused, as everywhere. Elsewhere GoPlus answers
  too. The explorer reads need `ETHERSCAN_API_KEY` (see "The explorer plan" below); Optimism and Unichain also have a
  public Blockscout that answers without a key.
- **Young tokens.** The bundle check runs on every chain it can read (`launchSafety`), not only the four with a
  launch feed: a young token on these chains is checked before a buy too.
- **Protected sending.** Optimism and Unichain (OP Stack) and Robinhood Chain (Arbitrum's stack) have no public
  mempool. On Polygon, Avalanche, Monad, HyperEVM and Arc RektBull hasn't reviewed a private network yet, and the
  page says so. Robinhood Chain orders by arrival, like Arbitrum, so no priority fee is offered there.
- **Wallet-wide scans stay where they were.** The new chains are `tradeOnly`: the free checkup, portfolio,
  approvals and claims keep reading Ethereum, Base, Arbitrum, Optimism, Polygon and BNB Chain (`WALLET_EVM`), so the
  free data plans aren't spent on eight more chains per scan.
- **The Wallet Tracker** follows wallets on every chain here once its `RPC_URLS_<CHAIN>` is set (no keyless endpoint
  answers its log queries on these chains), pushed as they happen once `RPC_WS_<CHAIN>` is set too
  ([WALLET_TRACKER.md](WALLET_TRACKER.md#how-a-trade-is-seen)). Alerts and one-tap copies work there; automatic
  copying stays where the budgets' contracts are.
- **Orders and automatic trading** (the Meme Router, the Trade Router, budgets) stay on the chains their audited
  contracts are deployed for; these chains are approve-each trading only.

## The explorer plan (owner's decision, 30 November 2026)

An RPC node (Chainstack) answers about the chain now and one block or transaction at a time; it keeps no index of a
wallet's history or a token's transfers, and verified source isn't onchain at all. Those come from an explorer's
indexer, which the token check, the bundle check, approvals, portfolio and Contract Audit read (`providers/explorer.js`).

- **Etherscan Lite** ($49 a month, $41.65 billed yearly; 5 calls a second, 100,000 a day): the cheapest plan that
  covers all twelve chains. Etherscan's free plan serves verified source everywhere, but history (transfers,
  transactions, logs) only on Ethereum, Arbitrum, Polygon, Monad and Unichain: not Base, BNB Chain, Optimism,
  Avalanche, Robinhood Chain or Arc, nor HyperEVM from 1 December 2026. Start on Lite, with overage switched on
  ($3 per 100,000 calls) and a monthly cap; move to a commercial plan (Advanced, $299) with demand, or at once if
  Etherscan's terms don't allow Lite for a commercial app (to confirm with Etherscan before relying on it).
- **Blockscout** can't replace it: its API covers Ethereum, Base, Arbitrum, Optimism, Polygon, Unichain, Robinhood
  Chain and Arc, but not BNB Chain, Monad or Avalanche (its chain list, checked 30 November 2026). Base and Polygon
  need its paid plan (Builder, $49). Its public explorers now refuse automated calls, except Optimism's and
  Unichain's. `BLOCKSCOUT_API_KEY` stays an optional second source.

## The fee wallet (owner's decision, 30 November 2026)

`SWAP_FEE_WALLET_EVM` starts as a Ledger: an ordinary account, which exists on every EVM chain at once, so the fee
lands safely on all twelve. It may later become a Safe multi-sig. A Safe is a contract: it exists only on the chains
it's deployed to, even at the same address, and a fee sent where it isn't lands at an address nobody can spend from.

- **Same address on every chain:** a Safe's address comes from its factory, version, setup (owners, threshold,
  fallback handler) and a salt. Deployed with the same four on each chain, it gets the same address (Safe's app:
  "Add another network"). Safe's v1.4.1 and v1.3.0 contracts, and the CREATE2 deployer, are at their standard
  addresses on all twelve chains (checked onchain, 30 November 2026), Robinhood Chain, HyperEVM, Monad and Arc
  included.
- **Signers** change per chain: each chain's Safe is its own contract. A Safe added on a new chain later starts with
  the original owners (its address depends on them), then gets the current ones.
- **The guard** (`src/trade/feeWallet.js`): when the fee wallet has contract code on any Trade desk chain, a chain
  where it has none, or whose code couldn't be read, isn't ready. Buys there are refused, saying why; sales go
  through without the fee (a way out is never blocked); LI.FI, which pays its fee onchain, isn't used from there.
  On the Ledger it never refuses anything. Each chain's code is read over RPC and kept for 10 minutes.
- **Switching to the Safe:** deploy it on all twelve chains first; claim any Relay balance with the Ledger (Relay's
  balance belongs to the address it was earned by); then set `SWAP_FEE_WALLET_EVM` and the fee wallet on LI.FI's
  portal. The Hyperliquid builder address stays the Ledger: users approve it once, and a Safe can't sign
  Hyperliquid's own actions. On Solana the same role is a Squads vault (`SWAP_FEE_WALLET_SOLANA`).
