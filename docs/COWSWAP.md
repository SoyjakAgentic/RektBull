# CoW Swap (built 1 December 2026)

A swap the user's wallet signs as an **order**, from the Trade page's **Protected swap** card. CoW Protocol's solvers
compete to fill it in a batch auction and settle it in one transaction, so:

- **no gas for the user's wallet**: the network cost is taken from what's sold, and shown in the quote;
- **no sandwiches**: the order is filled at a uniform clearing price, never in the public mempool;
- **nothing sold unless it fills**: an order not filled at its signed minimum within `COW_ORDER_VALID_SECONDS`
  (20 minutes) expires, and nothing moves.

Code: `src/trade/cow.js` (checks, the order, placing, status, cancelling), `src/providers/cow.js` (CoW's order book,
through `usage.track('cow')`), `src/routes/cow.js`, `public/cow.js`, migration `057_cow_orders.sql`. Tests:
`test/cow.test.js` (the order's EIP-712 hash and signature checked against a real filled CoW order; the appData
against a real CoW quote), `test/browser/cowSwap.js`.

Chains: the Trade desk's chains that CoW's order book serves, **Ethereum, Base, Arbitrum, BNB Chain, Polygon,
Avalanche and Robinhood Chain** (CoW's API slugs `mainnet`, `base`, `arbitrum_one`, `bnb`, `polygon`, `avalanche`,
`robinhood`, checked 1 December 2026). Optimism, HyperEVM, Monad, Arc and Unichain have no CoW order book.

## What RektBull checks

- **A buy runs every check the Trade card's swap runs** (`trade/rules.js` `prepare`): trading switched on, RektBull's
  token check, the bundle and insider check for a young token, the per-trade amount, taxes, and selling straight back.
  A token with any transfer tax is refused here (CoW's settlement can't fill taxed tokens), and so is a token still
  on its launchpad's bonding curve: the page points to the Trade card's swap for both.
- **A sale skips them**, as everywhere: a sale is how a user gets out.
- **CoW's quote is checked** against what was asked: the same tokens, the same amount, a sell order, not partly
  fillable, ERC-20 balances, RektBull's appData, and **the receiver is the signed-in wallet**, never anything from
  the request. A quote that differs is refused, not signed.
- **CoW's price is held to 0x's** for the same trade (Trade desk audit, TD-7): the minimum the wallet signs comes from
  CoW's quote, so a quote far below the market would become the order's limit. Before slippage, with CoW's network
  cost put back (0x's price leaves the gas to the wallet): a buy's amount after RektBull's fee against the Trade
  desk's own firm 0x quote for it (its fee taken too; where 0x refused the fee, the same 1% is taken off its amount), a sale's amount before the fee against 0x's price with no fee.
  More than `COW_MAX_PRICE_GAP_BPS` (3%) below is refused, and the page points to the Trade card's swap. A buy that
  can't be compared isn't prepared; a sale 0x can't price still goes (a way out isn't blocked by an outage), and its
  checks say the comparison couldn't run, and why (the page marks it "Not checked", never a tick).
- **The order the wallet signs** (EIP-712, domain "Gnosis Protocol" v2 on GPv2Settlement
  `0x9008D19f58AAbD9eD0D60971565AA8510560ab41`): sell exactly the amount, `feeAmount` 0 (the network cost is in the
  price, as CoW requires), receive at least the quote less RektBull's fee and the user's slippage
  (`trade_settings.slippage_bps`), valid until the quote's `validTo`.
- **The approval** is to CoW's vault relayer `0xC92E8bdf79f0507f65a392b0ab4667716BFE0110` only, for exactly the
  amount sold; an older, smaller approval is reset to 0 first (some tokens, like Ethereum's USDT, need that). None
  is asked for when the wallet already approved enough. CoW's two contracts must have code on the chain (read over
  RPC, kept an hour).
- **Placing**: the signature must recover to the signed-in wallet, the quote must be under 3 minutes old with at
  least a minute of the order left, and the uid CoW answers must be this order's own (its digest, owner and
  `validTo`). Smart-contract wallets (a Safe) can't sign CoW orders this way yet: the page says to use the Trade
  card's swap.
- **Cancelling** is a second signature (CoW's `OrderCancellations`), never refused while the order is open. An order
  a solver was already filling may still fill; the page shows which happened.

Selling the native coin (ETH, BNB, …) needs CoW's EthFlow contract, which isn't offered yet: a buy pays with the
wrapped coin or a stablecoin. A sale can receive the native coin.

## The fee

RektBull's fee is a **CoW partner fee** in the order's appData:

```json
{"appCode":"RektBull","metadata":{"orderClass":{"orderClass":"market"},"partnerFee":{"recipient":"<SWAP_FEE_WALLET_EVM>","volumeBps":100},"quote":{"slippageBips":100}},"version":"1.16.0"}
```

- The rate is the Trade desk's, `SWAP_FEE_BPS` (1%), never above CoW's 1% cap. The order's signed `appData` is the
  keccak256 of that JSON (keys sorted), so the fee can't be changed after the wallet signs.
- CoW takes it from the bought token at settlement, **only if the order fills**, and shows it in every quote before
  the wallet signs (the amount, and dollars).
- CoW pays partner fees out **weekly, in WETH on Ethereum**, to the recipient, keeping **CoW DAO's share**
  (`COW_DAO_SHARE_BPS`, 25% by default): 1% nets RektBull 0.75%. Payouts under 0.001 WETH roll over. No
  registration: the fee is tied to the app code.
- Because the payout is on Ethereum, the fee wallet must be able to receive there (docs/CHAINS.md, "The fee
  wallet"). A Ledger (an ordinary account) always can. A Safe not deployed on Ethereum couldn't: until it is, CoW
  buys are refused, saying why, and **sales go through without the fee** (a way out is never blocked).
- CoW's own protocol fee (a few basis points on some pairs, `protocolFeeBps` in the quote) is shown next to it.

**Points:** a filled order's fee (RektBull's net share, estimated at the quote) earns RektBull Points (`cow_swap`).
**Positions:** a filled buy adds to the Trade desk's position for the token (at what it cost), a filled sale shrinks
it, as with the Trade card's swaps.

## Switches and settings

- The admin panel's **CoW Swap** switch (and the **Trade desk** switch) stop new buys. Sales, placing an order
  already quoted, following open orders and cancelling never stop.
- `COW_API_URL` (`https://api.cow.fi`), `COW_APP_CODE` (`RektBull`), `COW_ORDER_VALID_SECONDS` (1200, 120 to 3600),
  `COW_DAO_SHARE_BPS` (2500), `COW_MAX_PRICE_GAP_BPS` (300, 50 to 2000: how far below 0x's price a CoW quote may be).
  No API key for CoW (0x's, `ZEROEX_API_KEY`, prices the comparison).
- The worker follows open orders every 15 seconds (`job('cow')`).
