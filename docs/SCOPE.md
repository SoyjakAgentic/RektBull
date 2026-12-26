# RektBull: Scope

*Carried over from `DAPPRADAR_INSPIRED_SCOPE.md` in soyjak-agentic, updated
with the decisions since: the RektBull name, crypto-only payments, paid
services, and free data plans first.*

---

## 0. Why this exists

DappRadar [announced its shutdown on 17 November 2025](https://cointelegraph.com/news/dappradar-shut-down-financial-unsustainability),
citing financial unsustainability. It tracked about 18,000 dapps across 93
chains. That leaves an opening, and a lesson: rankings, plus ads, plus a PRO
subscription, plus a token didn't pay for a large platform. Its paying
customers were mostly projects buying promotion, and that money disappears
in a downturn.

RektBull is built the other way round: **free data brings people in, and
paid runs that protect, find or save money pay the bills.**

## 1. Decisions so far

| Decision | Choice |
|---|---|
| Name and domain | **RektBull**, `rektbull.com` (owned). Also register `rektbull.app` and redirect it |
| Tagline | "Don't get rekt." |
| Project | Its own repository, service, database and keys, separate from soyjak-agentic |
| Payments | **Crypto only.** x402 for calls up to about $1; USDT/USDC credit top-ups for everything else; prepaid passes. No card payments |
| Accounts | Sign in with your wallet. Email optional, for alerts |
| Custody | RektBull never holds user funds or keys. Agents prepare transactions, users sign |
| Automatic trading | **Session keys** ([SESSION_KEYS.md](SESSION_KEYS.md)): users keep their own wallets and grant a limited, revocable permission enforced onchain. RektBull can trade within the caps but can never withdraw. Its own keys live in Google Cloud KMS |
| Data | Free provider plans first, with caching, daily limits and fallback |
| AI | Claude, called from one module; the model is a setting |

## 2. Positioning: a radar that acts

1. **Every page comes with an agent.** Rankings, dapp pages and wallet views
   each have an "Ask / Act" panel backed by paid runs.
2. **Safety comes first, not popularity.** Every listing shows a safety score
   next to its activity: audits, admin keys and upgradeability, exploit
   history, and how much of its activity looks fake.
3. **Coverage for 2026.** Less weight on NFT and gaming rankings; new
   sections for onchain AI agents, stablecoins and payments, real-world
   assets, DePIN, prediction markets, a safety hub, governance, and wallet
   reputation.

## 3. Paid services

Rule of thumb: price each service at **10% or less of the money it protects,
finds or saves**, and show that figure in the result.

| Group | Service | Price idea | Status |
|---|---|---|---|
| Protect | **Token quick check** (sellability, taxes, owner powers, holders) | 1 point or $0.25 | ✅ built, on `/safety` |
| Protect | **Token due diligence report** (+ liquidity, age, plain-English report) | $3; 5 a month with Safety Pro | ✅ built, on `/safety` |
| Find | **Airdrop and unclaimed-funds finder**: Merkl rewards on six chains and Merkle airdrops RektBull checked, each verified onchain; claims prepared for the wallet to sign | Check free; 5% of what's claimed, in the claimed tokens | ✅ built, on `/find` |
| Business | Sybil filtering for airdrops, team reports | $49–5k | after paid data |

**Free:** rankings, safety-score summaries, the airdrop and rewards check,
and **30 points a month** for signed-in wallets (a quick check is 1, a launch
check 2). **Safety Pro** ($9 for 30 days, $79 a year) covers every Safety desk
check, an AI allowance every 30 days and the Pro agents. The claim fee is 5% for everyone. Users pay for monitoring, deep
reports and volume, and a share of money found when they claim it here.

## 4. How people pay

| Who | How |
|---|---|
| Bots and other AI agents, one-off small calls | **x402**, USDC on Base, no account. Most x402 clients refuse over ~$1 a call by default, so this is the main rail for runs up to $1 |
| People on the site | **Credits**: top up once with USDT/USDC on Ethereum, BNB Chain or Base; each run is deducted |
| Monitors and unlimited use | **Prepaid passes** (30 / 365 days), bought from credits. Nothing renews automatically |
| Businesses | A stablecoin invoice for the quoted amount |

Details: [PAYMENTS.md](PAYMENTS.md).

## 5. Site structure (target)

Built so far: **Home** (`/`, the ask box), **Trade** (`/trade`, with
Perps, Aster, GMX and Predictions under it in the menu), **Launches** (`/launches`), **AI agents**
(`/agents`), **Portfolio** (`/portfolio`: holdings on six chains with the facts on each), **Find money**
(`/find`), **Research** (`/research`: the hack tracker and the weekly digest, reviewed by the owner before
it's published, and by email), and **Safety** (`/safety`). Every page
shares one header and footer (`src/pages/`). Discover, Markets, Opportunities, Governance, yield, the
Developer API and the MCP server were removed (26 December 2026) to keep RektBull on trading, and so
were the free wallet checkup, approval cleanup, the wallet monitor, the pre-sign check (extension and
Snap), the contract audit, Group Guard and the Wallet Checkup, Wallet Guardian and Claim Assistant agents.

```
Home
├── Trade           swaps, perps (Hyperliquid, Aster, GMX), predictions, automatic and copy trading
├── Launches        new launches, graduations, launch checks
├── AI agents       your agents, and agents for communities
├── Portfolio       wallet tracking with agent alerts and proposals
├── Find money      airdrops and unclaimed rewards
├── Research        Hack tracker, weekly digest (owner-reviewed) and newsletter
└── Safety          token checks, risk scores, your alerts
```

## 6. Roadmap

**Trade desk back on (decided 2026-11-04):** it launches with trades the user signs on Base; automatic trading follows the Trade Router's deployment ([LAUNCH_PLAN.md](LAUNCH_PLAN.md)).

**Order of work (decided 2026-11-02):** the trade desk is paused where
[TRADE_DESK_STATUS.md](TRADE_DESK_STATUS.md) says, and the **Safety desk**
comes first, one PR per step:

1. ✅ Safety pages for what's built: token quick check and report, with
   sign-in, credits, top-ups and passes (`/safety`).
2. ✅ Free points and Safety Pro. (Approval cleanup and the pre-sign check, built
   as steps 2 and 3, were removed on 26 December 2026.)
3. ✅ Airdrop and unclaimed-funds finder (`/find`): Merkl rewards and admin-added Merkle airdrops, each verified onchain; free check, 5% claim fee as a transfer the user signs with the claim.

**Deployment comes after the planned desks** (decided 2026-11-02): see
[LAUNCH_PLAN.md](LAUNCH_PLAN.md) for the build order before launch and the
deployment runbook.

Alerts reach users on Telegram, by email and as browser notifications, so
nobody has to visit the site.


Then back to the trade desk (milestone 4), unless the Safety desk shows
something more worth doing.


| Phase | Scope |
|---|---|
| **Now (this repo)** | API service; wallet sign-in; credits, USDT/USDC top-ups, passes, x402; token quick check and report; free-plan provider layer; tests and CI |
| **Next** | Website (Safety pages first: the token check UI); listing pages for 5 chains; safety score v1; airdrop checker |
| **v1** | Filtered activity (sybil/wash filter), onchain-agents hub, stablecoin and RWA pages, position risk monitor |
| **v2** | DePIN and prediction-market hubs, project listing console (the public API, MCP server and governance hub were dropped, 26 December 2026) |
| **v3** | Embeddable widgets, wallet reputation, weekly research digests |

## 7. Open questions

1. **Which crypto features move from soyjak-agentic, and when.** See
   [MIGRATION_FROM_SOYJAK.md](MIGRATION_FROM_SOYJAK.md). Custody is decided:
   Soyjak's custodial wallets are replaced by session keys
   ([SESSION_KEYS.md](SESSION_KEYS.md)).
2. **Smart-contract wallet sign-in** (EIP-1271, e.g. Safe). Plain wallets only for now.
3. **Solana payments.** USDC on Solana (x402 is widely used there) is planned
   but not built; Solana is covered for token checks only.
4. **How open the safety-score method is.** Fully open builds trust, but makes it easier to game.
5. **Legal review** before AI trade proposals and forecasts go live: in some
   places they may count as investment advice.
