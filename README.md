# RektBull

**Don't get rekt.** RektBull checks every coin before you trade it, and trades
from your own wallet: by hand, by copying traders, or within limits you sign.
It is the crypto-only spin-off of Soyjak Agentic and is built and deployed on
its own: its own service, database and keys.

- **Crypto only, and only fees.** RektBull sells nothing (no plans, passes,
  credits or paid checks): it's paid by fees on results, a share of a trade
  that fills or a claim that works (docs/PAYMENTS.md). No card payments.
- **Sign in with your wallet.** The wallet is the account; email is optional.
- **Never holds user funds.** Agents prepare transactions, users sign them.
- **Free data plans first.** Every provider call is cached and counted
  against its plan's daily limit, with fallback to the next provider.

## What works today

| Endpoint | What it does |
|---|---|
| `GET /v1/catalog` | RektBull's fees (the claim fee, the Polymarket profit share) |
| `POST /v1/auth/nonce`, `POST /v1/auth/verify` | Sign in with your wallet: an EVM wallet (EIP-4361) or a Solana wallet (Sign In With Solana, `kind: "solana"`) |
| `POST /v1/auth/link/nonce`, `POST /v1/auth/link/verify`, `POST /v1/auth/unlink` | Link the other kind of wallet to your account, or unlink one (never the only one). Accounts are never merged |
| `GET /v1/me` | The signed-in account |
| `GET /v1/aster/config`, `GET /v1/aster/markets`, `POST /v1/aster/relay` | Aster perps (docs/ASTER.md): markets, and passing on requests signed in the browser by the user's trading key or wallet (never withdrawals) |
| `GET /token`, `GET /v1/tokens/:chain/:token/page`, `…/trades`, `…/candles` | A coin's page: its checks (each naming its source), chart and trades, free |
| `GET /v1/admin/provider-usage` | Calls per data provider per day, against their limits |
| `GET /trade` | The trading page: connect a wallet, sign in, check and sign trades, set automatic-trading limits |
| `POST /v1/trading/proposals`, `…/:id/approve`, `…/:id/submitted` | Approve-each trading on Base: RektBull checks the trade and builds it, the user's wallet signs it |
| `GET/PUT /v1/trading/settings`, `GET /v1/trading/positions`, `GET /v1/trading/limits` | Safety settings, positions from RektBull trades, onchain router limits |
| `POST/GET /v1/trading/permissions` | Register an automatic-trading permission (checked in full before it's stored) |
| `GET /v1/trading/auto/delegation`, `GET /v1/trading/auto/allowances` | The exact permission to sign, and the approvals the router needs |
| `POST/GET /v1/trading/auto/intents` | Automatic trades (Base Sepolia until the audit): simulated, then sent by RektBull's session key through the user's permission |
| `GET /perps`, `GET /v1/hyperliquid/markets`, `…/account`, `…/approvals` | Hyperliquid perps: markets for everyone; the signed-in wallet's own margin, positions, orders and approvals (docs/HYPERLIQUID.md) |
| `GET /v1/crosschain/config`, `POST /v1/crosschain/quotes`, `…/swaps/:id/submitted`, `GET …/swaps` | Cross-chain swaps: Relay first, then LI.FI; each quote checked (RektBull's 0.5%, the provider's own contracts, the user's own wallet, a simulation), sent by the user's wallet (docs/CROSSCHAIN.md) |
| `POST /v1/hyperliquid/exchange` | Passes on an order, cancel, leverage change or approval signed in the browser; never a transfer or withdrawal |
| `GET /points`, `GET /v1/points`, `GET /v1/points/info` | RektBull Points: a rebate of trading fees (30%, $0.10 a point, at most 600 million as rewards, of a 1 billion supply), held until the token launch (docs/POINTS.md) |
| `GET /predictions`, `GET /v1/polymarket/events`, `…/markets/:slug`, `…/books/:assetId`, `…/positions` | Polymarket: markets, order books, resolution notes and positions (docs/POLYMARKET.md) |
| `GET /v1/polymarket/wallet`, `POST …/wallet/deploy`, `…/wallet/transactions`, `POST /v1/polymarket/orders` | The user's Polymarket wallet set-up and orders, prepared for their wallet to sign; signed orders go from the browser to Polymarket |
| `GET /v1/hyperliquid/auto`, `POST …/auto/grant`, `…/auto/revoke`, `POST/DELETE …/auto/intents` | Automatic perps trading through RektBull's agent, within the user's limits (enforced by RektBull, not onchain) |

Token checks cover Ethereum, Base, Arbitrum, Optimism, Polygon, BNB Chain and
Solana. Example:

```bash
curl localhost:8080/v1/tokens/base/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913/page
```

## Try it on your own computer (one command)

You need Docker Desktop, a free 0x API key, and a wallet extension (MetaMask,
Coinbase Wallet or Phantom) in your browser.

```bash
git clone https://github.com/SoyjakAgentic/RektBull.git
cd RektBull
git checkout claude/dappradar-website-outline-wdv0qx
cp .env.local.example .env      # then put your 0x key and fee wallet in .env
docker compose up               # first run builds the app: give it a few minutes
```

When the terminal shows `RektBull API listening on 8080`, open
**http://localhost:8080/trade** in the same browser as your wallet (a coin's
checks are on its page, **http://localhost:8080/token**). Ctrl+C
stops it; your trade history is kept until `docker compose down -v`.

Trades are real (Base mainnet), signed by your wallet, from your wallet back to
your wallet. Only you can open the page; nothing is put online.

**"This page can't be reached"** means nothing is answering on that computer:
- Is `docker compose up` still running, and did it print `listening on 8080`?
  If it stopped, the lines just before tell you why.
- Open it in a browser **on the same computer** that runs Docker. `localhost`
  on a phone or another machine is that device, not yours.
- Use `http://`, not `https://`.
- Something else on port 8080? Stop it, or change the left number in
  `docker-compose.yml` (`"127.0.0.1:8081:8080"`) and open :8081, setting
  `SIWE_DOMAIN` and `SIWE_URI` to match.

## Run it locally

```bash
cp .env.example .env        # fill in what you have; most of it is optional
npm install
npm run db:migrate          # needs DATABASE_URL (also run automatically on start)
npm run dev                 # SERVICE_ROLE=all: API + background jobs
```

With no keys at all, token checks still run on public RPCs, GoPlus and
DexScreener; the explorer checks (verified source, roles) need a free
Etherscan or Blockscout key, and the digest and AI forecasts need `ANTHROPIC_API_KEY`.

## Tests

```bash
npm test                                                            # unit tests
TEST_DATABASE_URL=postgres://user:pass@localhost/rektbull_test npm test   # + end-to-end
TEST_DATABASE_URL=postgres://user:pass@localhost/rektbull_test npm run test:browser   # the pages, in Chromium
```

The autonomous end-to-end test (`TEST_DATABASE_URL=… node --test test/autonomous.e2e.js`,
after `cd contracts && npm install && npx hardhat compile`) runs automatic
trading on a local copy of Base Sepolia against MetaMask's real contracts.

The browser tests (`test/browser/`) drive the pages in Playwright's Chromium with a
stand-in wallet. `npm run test:browser`
runs them one at a time (each rebuilds the schema) and prints a summary;
`npm run test:browser -- safetyPage tradePage` runs only those. They aren't part of
`npm test`, but CI runs them (the `browser` job). Locally they need Chromium for
Playwright (`npx playwright install chromium`). Contract tests are in `contracts/`
(`cd contracts && npm test`).

The end-to-end test drops and recreates the schema in that database, runs a
fake Base node, and covers sign-in, the free allowance, and the paths that
need a database end to end. CI runs both.

## Layout

```
src/
  server.js            web / worker / all
  app.js               Express app, error handler
  routes/              HTTP endpoints
  auth/siwe.js         Sign in with your wallet
  payments/            catalog (RektBull's fees), free-use limits
  providers/           RPC with fallback, Etherscan/Blockscout, DexScreener,
                       per-provider usage limits
  services/            tokenRisk (ported from Soyjak), dueDiligence
  ai/claude.js         the one place Claude is called
  lib/cache.js         memory + database cache
migrations/            SQL, applied in order
docs/                  scope, payments, free tier, deploy, migration from Soyjak
```

## Docs

- [/privacy](public/privacy.html): what RektBull keeps, why, who else sees it, for how long; download and delete (`src/privacy/`)
- [docs/SCOPE.md](docs/SCOPE.md): what RektBull is, what it covers, roadmap
- [docs/PAYMENTS.md](docs/PAYMENTS.md): every fee RektBull takes, how each is paid, and where it goes
- [docs/FREE_TIER.md](docs/FREE_TIER.md): which free data plans each service runs on
- [docs/SESSION_KEYS.md](docs/SESSION_KEYS.md): automatic trading without custody (design)
- [docs/AI_PROPOSALS.md](docs/AI_PROPOSALS.md): AI forecasts, the public track record, and proposals (free; paid by the AI builder fee on fills)
- [docs/POINTS.md](docs/POINTS.md): RektBull Points, a rebate of trading fees, held until the token launch
- [docs/POLYMARKET.md](docs/POLYMARKET.md): prediction markets on Polymarket, from the user's own wallet
- [docs/CHAINS.md](docs/CHAINS.md): the Trade desk's chains, added by measured DEX volume, and what differs on each
- [docs/CROSSCHAIN.md](docs/CROSSCHAIN.md): cross-chain swaps through Relay and LI.FI, the 0.5% fee and how it's claimed
- [docs/HYPERLIQUID.md](docs/HYPERLIQUID.md): perps on Hyperliquid, manual and automatic, and what's enforced where
- [docs/TRADE_DESK_STATUS.md](docs/TRADE_DESK_STATUS.md): what's left before launch on the trade desk, what switches each automatic feature on, and what's built
- [docs/AUDIT_BRIEF.md](docs/AUDIT_BRIEF.md): scope, guarantees and questions for the contract audit
- [docs/REAL_WALLET_TESTING.md](docs/REAL_WALLET_TESTING.md): the checklist for testing MetaMask, Safe and Coinbase by hand
- [docs/DEPLOY.md](docs/DEPLOY.md): Cloud Run, secrets, and the domain
- [docs/MIGRATION_FROM_SOYJAK.md](docs/MIGRATION_FROM_SOYJAK.md): which crypto pieces move here from soyjak-agentic, and which don't
