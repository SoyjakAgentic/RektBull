# Cross-chain swaps (built 30 November 2026)

Send a token on one chain and receive a token on another, in one go, from the Trade page's **Cross-chain swap**
card. RektBull doesn't bridge anything itself: it asks two cross-chain aggregators for a quote, checks the one it
uses, and the user's own wallet sends it. Code: `src/trade/crosschain.js` (quotes, checks, status),
`src/trade/crosschainFees.js` (the fee, for the admin panel), `src/providers/relay.js`, `src/providers/lifi.js`,
`src/routes/crosschain.js`, `public/crosschain.js`. Paused with the admin panel's **Cross-chain swaps** switch:
new quotes stop; swaps already sent are still followed to the end.

Chains: Ethereum, Base, Arbitrum, Optimism, Polygon, BNB Chain and Solana, in both directions. Tokens: each
chain's native coin, USDC and USDT, or any token by its address.

## Which provider (owner's decision, 30 November 2026)

1. **Relay** (relay.link) first, and by default: its fee to RektBull is the clearest. It's an app fee in basis
   points that Relay adds to the quote and shows in it (`fees.app`).
2. **LI.FI** (li.quest) only when Relay can't quote the swap (or, since it pays the fee onchain, not from a chain
   where a contract fee wallet isn't deployed: docs/CHAINS.md, "The fee wallet"), or Relay would deliver more than
   `CROSSCHAIN_LIFI_MARGIN_BPS` (0.5%) less than LI.FI. LI.FI is used from EVM chains only, for now.

Both are asked at once; the page says which was used and why, and what the other one quoted (or why it couldn't).

## The fee

RektBull's fee is `CROSSCHAIN_FEE_BPS`, **0.5%** of what's sent (never above 1%), on top of the provider's own.
MetaMask charges 0.875% for its bridge. Every quote shows the fee, in the token and in dollars, before the wallet
signs; a quote that doesn't show it is refused, never sent without it.

| | Relay | LI.FI |
|---|---|---|
| How it's asked | `appFees: [{ recipient: SWAP_FEE_WALLET_EVM, fee: "50" }]` | `integrator=LIFI_INTEGRATOR&fee=0.005` |
| Shown in the quote | `fees.app` (amount, dollars) | `estimate.feeCosts[].feeSplit.integratorFee` |
| How RektBull is paid | A balance at Relay, in USDC (or the route's fee currency), claimed by the fee wallet | Onchain, in the token sent, by LI.FI's FeeForwarder in the same transaction, to the fee wallet set on LI.FI's portal |
| Its own fee | Relayer and gas on the destination chain | 0.25% (LI.FI's fixed fee), plus the bridge's |
| Share of RektBull's fee kept | None | LI.FI "may receive a share depending on use case and volume"; each quote's `feeSplit` shows it, and the page says what LI.FI keeps |

Relay collects no app fee on swaps worth under about $5 (its docs: the fee must be over $0.025), or on plain
transfers: those quotes show no fee and are refused, so LI.FI is tried.

**Points:** a swap's fee earns RektBull Points (`crosschain`) once the swap has arrived, like every other trading fee.

**Bookkeeping:** each swap is a row in `crosschain_swaps` (migration 053): the provider and why, what was sent, what
was expected and the minimum, the fee (for LI.FI, RektBull's share), the provider's fee, and how it ended. The fee
counts as earned only when the swap succeeded, and the chain shows it paid (referral audit re-review, 2 December 2026):
a LI.FI swap only when its transaction is the quoted call, sent by the swap's own wallet (or found in that wallet's
batch by tracing, asked again while a trace can't be read just now), so a transfer built under RektBull's integrator
name with no fee earns nothing; a Relay swap per Relay request, with the deposit Relay saw recorded as its hash (none,
when Relay lists none). Each payment counts once, for any product (`fee_txs`), and only a LI.FI swap that succeeded
holds its hash (migrations 062, 063): Relay swaps are followed by their request. The worker asks Relay or LI.FI for each sent swap's status every
30 seconds (and the page asks while it's open).

### Claiming Relay's fee balance

Relay's fee builds up as an off-chain balance at Relay for the fee wallet. It's paid out only on a signature from the
fee wallet itself (Relay's `POST /app-fees/{wallet}/claim` returns a message to sign, EIP-191; checked against Relay's
SDK 9.0.1, which signs a 32-byte message as raw bytes). So:

1. The admin panel (Dashboard → **Cross-chain swap fees**) shows the balance waiting at Relay, per currency and chain.
2. **Claim to the fee wallet** starts the claim. The recipient is always the fee wallet (`SWAP_FEE_WALLET_EVM`): the
   request has no field for another, and the server sets it.
3. The owner connects the fee wallet (their hardware wallet) and signs Relay's message.
4. The server checks the signature recovers to the fee wallet, and only then passes it to Relay's
   `/execute/permits` (no other endpoint). Relay pays the balance to the fee wallet, less the claim's network fee.
   The claim is logged in the change log.

The panel's check recovers an ordinary wallet's signature (a hardware wallet). If the fee wallet is a Safe, Relay
accepts its signature too (EIP-1271), but claim on Relay's own dashboard or SDK instead: the panel refuses it.

Nothing else in the admin panel can move money. LI.FI's fee needs no claim; fees from before LI.FI's FeeForwarder
(in its FeeCollector) are shown, and withdrawn on LI.FI's portal.

## The checks (each named on the page, with its source)

A quote is used only when all of these hold; otherwise it's refused and the page says which one failed.

- **The recipient is the user's own wallet.** It comes from the account, never the request: the EVM wallet for EVM
  chains, the linked Solana wallet for Solana (with none linked, swaps to or from Solana are refused). Relay: the
  quote's `details.recipient`, every payment in its order, and every refund (only to the user's own wallets).
  LI.FI: `action.toAddress`.
- **RektBull's fee is in the quote, at the rate asked** (within rounding; a fee higher than asked is refused too).
- **Only the provider's own contracts, and what the transaction itself does.** Every transaction goes to them, and
  an approval only to them, only for this swap's amount. The addresses are pinned in the code, not taken from the
  provider, and were checked onchain on all six EVM chains (30 November 2026). The calldata is read, not only the
  quote's JSON (Trade desk audit, TD-3, December 2026):
  - Relay: only its Depository `0x4cd00e387622c35bddb9b4c962c136462338bc31`, and only one deposit:
    `depositErc20(depositor, token, amount, id)` or `depositNative(depositor, id)`, from the user's wallet, of
    exactly the token and amount asked, for the quote's order (`protocol.v2.orderId`, whose payments and refunds are
    the ones checked above), with at most an approval of the token to the Depository for that amount. Relay's routers
    and approval proxies (RelayRouter v3.2 `0x0729e2a4…`, v3 `0xb92fe925…`, their ApprovalProxies, RelayReceiver)
    run multicalls whose destination the calldata doesn't show, so a quote through them is refused and LI.FI is tried.
    On Solana, only Relay's Depository program `99vQwtBwYtrqqD9YSXbdum3KBdxPAVxYTaQ3cfnJSrN2` (and the compute
    budget, which RektBull leaves out and sets itself), only the user's wallet signs, and one deposit: `deposit_native`
    or `deposit_token` (of the token sent), of exactly the amount asked (the u64 after the 8-byte instruction name),
    for the quote's order (the 32 bytes after it).
  - LI.FI: its Diamond, `0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae`, and the transaction's own `BridgeData` (every
    LI.FI facet's first argument): the receiver is the user's wallet, the destination chain the one asked, no call at
    the other end (`hasDestinationCall` false), the bridge a reviewed one and the one the quote names, the integrator
    RektBull's, and, with no swap first, the token sent. To Solana, LI.FI's receiver isn't an EVM address, so LI.FI
    isn't used there (Relay is).
  - The amount: exactly what the user asked to send, and coins sent only when the native coin is what's sent.
  - The browser's signing guard reads the same: a Relay deposit only for the user's wallet, a LI.FI bridge only to it
    and with no call at the end (docs/SIGNING_GUARD.md).
- **LI.FI: only reviewed bridges** (`LIFI_BRIDGES`, sent to LI.FI as `allowBridges` and checked in the route):
  across, stargateV2, cctp, cctpFast, relaydepository, mayan, mayanMCTP, mayanFastMCTP, arbitrum, polygon, near.
- **A simulation.** EVM: every transaction, in order, from the user's wallet (`eth_simulateV1`). Solana: the
  transaction RektBull builds from Relay's instructions (`simulateTransaction`; lookup tables read from the chain,
  not the quote). A swap that fails, or can't be simulated, is refused.

A quote is good for 10 minutes; the page asks for a fresh one after a minute.

## Settings

| Setting | Default | |
|---|---|---|
| `CROSSCHAIN_FEE_BPS` | `50` | RektBull's fee (0.5%); at most 100 |
| `CROSSCHAIN_LIFI_MARGIN_BPS` | `50` | How much more LI.FI must deliver to be used over Relay |
| `RELAY_API_KEY` | | Needed for Relay's quotes (`/quote/v3`); from dashboard.relay.link. A secret: the environment's secret settings |
| `LIFI_API_KEY` | | Optional: 200 requests a minute instead of 200 per 2 hours. A secret |
| `LIFI_INTEGRATOR` | `rektbull` | The integrator name registered on LI.FI's portal |
| `LIFI_BRIDGES` | (the list above) | LI.FI's bridges RektBull allows |
| `SWAP_FEE_WALLET_EVM` | | The fee wallet: Relay's app fee recipient, and the wallet to set on LI.FI's portal |

## What the owner sets up

1. **Relay:** create an App and an API key at dashboard.relay.link; put it in `RELAY_API_KEY` (the environment's
   secret settings). The fee wallet appears on Relay's dashboard after the first quote that names it.
2. **LI.FI:** register the integrator `rektbull` on portal.li.fi and set its fee wallet to `SWAP_FEE_WALLET_EVM`.
   Until then LI.FI refuses quotes with a fee (code 1011), so RektBull uses Relay only.
