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

RektBull is built the other way round: **free checks bring people in, and
fees on the trades and claims they lead to pay the bills.**

## 1. Decisions so far

| Decision | Choice |
|---|---|
| Name and domain | **RektBull**, `rektbull.com` (owned). Also register `rektbull.app` and redirect it |
| Tagline | "Don't get rekt." |
| Project | Its own repository, service, database and keys, separate from soyjak-agentic |
| Payments | **Crypto only, and only fees** (the owner, 26 December 2026): a share of a trade that fills or a claim that works, never a plan, pass, credit or paid check ([PAYMENTS.md](PAYMENTS.md)). No card payments |
| Accounts | Sign in with your wallet. Email optional, for alerts |
| Custody | RektBull never holds user funds or keys. Agents prepare transactions, users sign |
| Automatic trading | **Session keys** ([SESSION_KEYS.md](SESSION_KEYS.md)): users keep their own wallets and grant a limited, revocable permission enforced onchain. RektBull can trade within the caps but can never withdraw. Its own keys live in Google Cloud KMS |
| Data | Free provider plans first, with caching, daily limits and fallback |
| AI | Claude, called from one module; the model is a setting |

## 2. Positioning: a radar that acts

1. **Every page comes with an agent.** Coin pages, launches and wallet views
   each lead to a trade or an alert.
2. **Safety comes first, not popularity.** Every listing shows a safety score
   next to its activity: audits, admin keys and upgradeability, exploit
   history, and how much of its activity looks fake.
3. **Coverage for 2026.** Less weight on NFT and gaming rankings; new
   sections for onchain AI agents, stablecoins and payments, real-world
   assets, DePIN, prediction markets, a safety hub, governance, and wallet
   reputation.

## 3. What RektBull is paid for

RektBull sells nothing (the owner, 26 December 2026). Its checks, agents and AI forecasts are free; it's paid by fees
on results only, each set out in [PAYMENTS.md](PAYMENTS.md):

| Group | Service | Fee | Status |
|---|---|---|---|
| Trade | Swaps, launchpad and DEX buys, automatic and copy trading | A share of each trade (1% on the Trade desk; the venues' builder or UI fees on perps and Polymarket) | ✅ built, on `/trade` |
| Protect | Every coin checked before you buy it (sellability, taxes, owner powers, holders; the launch check for young coins) | Free, part of the trade | ✅ built, on `/token` and the Trade desk |
| Find | **Airdrop and unclaimed-funds finder**: Merkl rewards on six chains and Merkle airdrops RektBull checked, each verified onchain; claims prepared for the wallet to sign | Check free; 5% of what's claimed, in the claimed tokens, one rate for everyone | ✅ built, on `/find` |

Trading fees earn RektBull Points back (a 30% rebate, held until the token launch, [POINTS.md](POINTS.md)).

## 5. Site structure (target)

Built so far: **Home** (`/`, the ask box), **Trade** (`/trade`, with
Perps, Aster, GMX and Predictions under it in the menu), **Launches** (`/launches`), **AI agents**
(`/agents`), **Portfolio** (`/portfolio`: holdings on six chains with the facts on each), **Find money**
(`/find`), **Research** (`/research`: the hack tracker and the weekly digest, reviewed by the owner before
it's published, and by email), and **Safety** (`/safety`: your alerts and account). Every page
shares one header and footer (`src/pages/`). Discover, Markets, Opportunities, Governance, yield, the
Developer API and the MCP server were removed (26 December 2026) to keep RektBull on trading, and so
were the free wallet checkup, approval cleanup, the wallet monitor, the pre-sign check (extension and
Snap), the contract audit, Group Guard and the Wallet Checkup, Wallet Guardian and Claim Assistant agents; then
Safety Pro, AI credits, top-ups, x402, NOWPayments, prepaid passes and free points, and the paid quick check, launch
check and token report (a coin's checks are free on its page and before each trade).

```
Home
├── Trade           swaps, perps (Hyperliquid, Aster, GMX), predictions, automatic and copy trading
├── Launches        new launches, graduations, launch checks
├── AI agents       your agents, and agents for communities
├── Portfolio       wallet tracking with agent alerts and proposals
├── Find money      airdrops and unclaimed rewards
├── Research        Hack tracker, weekly digest (owner-reviewed) and newsletter
└── Safety          your alerts and account
```

## 6. Roadmap

**Trade desk back on (decided 2026-11-04):** it launches with trades the user signs on Base; automatic trading follows the Trade Router's deployment ([LAUNCH_PLAN.md](LAUNCH_PLAN.md)).

**Order of work (decided 2026-11-02):** the trade desk is paused where
[TRADE_DESK_STATUS.md](TRADE_DESK_STATUS.md) says, and the **Safety desk**
comes first, one PR per step:

1. ✅ Safety pages for what's built (`/safety`). (The paid checks, credits, top-ups, passes, free points and Safety
   Pro built here, and approval cleanup and the pre-sign check, were removed on 26 December 2026.)
2. ✅ Airdrop and unclaimed-funds finder (`/find`): Merkl rewards and admin-added Merkle airdrops, each verified onchain; free check, 5% claim fee as a transfer the user signs with the claim.

**Deployment comes after the planned desks** (decided 2026-11-02): see
[LAUNCH_PLAN.md](LAUNCH_PLAN.md) for the build order before launch and the
deployment runbook.

Alerts reach users on Telegram, by email and as browser notifications, so
nobody has to visit the site.


Then back to the trade desk (milestone 4), unless the Safety desk shows
something more worth doing.


| Phase | Scope |
|---|---|
| **Now (this repo)** | API service; wallet sign-in; the Trade desk with its checks; free-plan provider layer; tests and CI |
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
3. **How open the safety-score method is.** Fully open builds trust, but makes it easier to game.
4. **Legal review** before AI trade proposals and forecasts go live: in some
   places they may count as investment advice.
