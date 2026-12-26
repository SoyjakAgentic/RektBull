# The admin panel (/admin)

For RektBull's owners. Open `/admin` and sign in with a wallet listed in
`ADMIN_WALLETS`.

## The rules

- **Who:** only wallets in `ADMIN_WALLETS`. Anyone else gets "This wallet isn't an admin".
- **A fresh signature:** reading needs any sign-in. Every change needs a sign-in
  from the last 15 minutes; after that the panel asks you to sign in again.
- **A reason, and a log:** every change asks why, and is kept in the change log
  with who made it, when, and the value before and after (`admin_log`).
- **Limits:** each value has bounds, so a typo can't set an audit to $0.
- **What it can't do:** move money, show or change an API key, or change a
  contract. The 1% trade fee and the 0.1% yield fee are fixed in the audited
  contracts. The one claim it can start is RektBull's own cross-chain fee
  balance at Relay, paid only to the fee wallet and only on that wallet's own
  signature (below, and docs/CROSSCHAIN.md).
- **Cost:** no new service. Settings are a few rows in the existing database,
  read again at most once a minute; nothing runs on a timer for the web service.

## Prices

| What | Can change | Limits |
|---|---|---|
| Paid runs (quick check, report, launch check, contract audit, pre-sign check, proposal summary, approval cleanup) | Price, and points where a run takes points | Free ($0: signed in, capped a day) to $1,000; 1 to 100 points |
| Safety Pro, 30 and 365 days | Price | $1 to $1,000 |
| Claim fee | Standard and Safety Pro rate | 0% to 10%; Safety Pro no higher than standard |
| Yield move fee | Nothing | Fixed by the Yield Router |
| Free points | A month, a new wallet's, per IP a day | 0 to 1,000; a new wallet no more than everyone |
| Safety Pro AI allowance | Dollars every 30 days | $0 up to the 30-day pass price |

A new price applies to new purchases; passes already bought keep what they
paid for. Pages, FAQs, structured data, `llms.txt`, the catalog API and the
402 answers all read the current price (page text uses `{{price:<product>}}`
placeholders, filled per request by `payments/catalog.fill()`). "Default"
puts a product back to the price in `src/payments/catalog.js`.

## AI agents

Each agent (the eight on the AI agents tab, Group Guard, Channel Poster and
Contract Audit) is in one of three states:

- **Active:** listed and working.
- **Hidden:** keeps working for anyone already using it and by its direct
  link, but drops out of the lists, the agents page, the sitemap and
  `llms.txt`; its page is `noindex`.
- **Off:** paused. New runs are refused with a plain message (a paid run before
  any charge), schedules stop, and its users get one alert: accounts that had it
  on, each Group Guard group, and each Channel Poster owner. Settings are kept,
  so switching it back on carries on where it was.

## Services

Any service can be paused, or paused and hidden, and switched back on, without
a deploy (`src/admin/services.js`). The owner asked for both on 22 November
2026.

Each service is in one of three states:

- **On:** working and shown.
- **Paused:** new work is refused with a plain message. It's still shown, and
  says so: a paused check's button on the Safety page is off and reads "paused
  for now".
- **Paused and hidden:** also taken off the site.
  - **Removed:** its menu link, tiles, cards and buttons are hidden on every
    page.
  - **Desk pages** (Trade, Perps, Predictions) drop out of the sitemap and
    `llms.txt` and are marked `noindex`. They still open by their link and say
    they're paused, so anyone holding a position can still sell, close or
    redeem there. The pages are built once by CI, so the `noindex` and the notice
    are put in by the page's own script from `/v1/site` (search engines that run
    scripts, such as Google, read them); for a desk hidden for good, change its
    default in the code so the next build carries it.
  - **Only where there's something to hide:** the panel offers "Pause and
    hide" only for services that have something on the site.
  - **How:** pages mark what belongs to a service (`<!--svc:id-->…<!--/svc:id-->`
    for cards and tiles, `<!--svc-inline:id-->…` for links and buttons). A
    hidden one stays in the page, hidden, so the page's scripts still work.

- **The rule:** pausing stops new work only. Selling, closing, cancelling,
  withdrawing, redeeming and revoking always stay open, as with region blocks.
- **Paid checks:** a paused check is refused before any charge, and before its
  input is even read. The quick check, the token report, the launch check, the
  pre-sign check, the proposal summary and approval cleanup each have a
  switch.
- **Desks:**

  | Desk | Pausing stops | Still open |
  | --- | --- | --- |
  | Trade desk, including Launches buys | Buys, and new automatic-trading permissions and intents | Sells, cancels, revokes |
  | Perps (Hyperliquid) | Opening or adding to positions, leverage and margin changes, new agent approvals | Closing, cancelling, revoking |
  | Predictions (Polymarket) | Buys, approvals, wallet set-up, funding, new automatic trading | Selling, redeeming, withdrawing, stopping automatic trading, sending what was prepared |
  | Yield moves | Deposits and moves, new automatic permissions | Withdrawals to the wallet, revokes |
  | Airdrop and unclaimed-funds finder | New checks and claims | Confirming a claim already sent |
  | Governance votes | New votes | — |
  | Free wallet checkup | New checkups | — |

- **Users see:** a plain message ("… is paused by RektBull for now. Nothing
  was charged. Still open: …"). The Safety page turns a paused check's button
  off, the catalog and the developer reference mark it `paused`, and the API
  answers `503 service_paused`.
- **How a switch is kept:** it's read from the database on every request, so
  it takes effect at once on every instance. Each change needs a reason and is
  logged.
- **Defaults:** the token report starts paused and hidden (`default_state`).
  "Back to the default" stores nothing.
- **Elsewhere:** AI agents, the emergency stops and the AI forecasts and picks
  keep their own switches (above, below, and the AI forecasts card).

## Emergency stops

- **Automatic trading:** no automatic trades or stop-loss / take-profit exits are
  sent, and trades waiting to be sent are cancelled (not kept for later at a
  stale price). Trades already sent are still confirmed. On Polymarket it holds
  every buy RektBull's key makes (the AI's entries and automatic copies); a copied
  sale of what copying bought still goes out, as it does under a pause
  (docs/POLYMARKET.md, "Copy trading").
- **Automatic yield moves:** no automatic deposits or moves are sent.

A stop is read from the database on every pass of the trade service, so it
takes effect within one tick. It never stops a user acting from their own
wallet, and revoking always works.

## Region blocks

Lists of places where trading through RektBull is refused, checked on
RektBull's server before anything is sent to the venue
(`src/compliance/regions.js`). The owner's call of 26 November 2026: RektBull
never sends, or helps send, an order the venue itself wouldn't take from where
the user is.

| List | What it covers | Default |
|---|---|---|
| Hyperliquid perps (`hyperliquid`) | Manual trading: the user's own wallet signs, from their own device | Hyperliquid's own list |
| Aster perps (`aster`) | Manual trading: the trading key in the user's browser signs; opening, leverage and margin changes, and approving a key or the fee | Aster's own list (its Terms & Conditions) |
| GMX perps (`gmx`) | Manual trading: preparing opens, which the user's own wallet sends to GMX's contracts | GMX's terms: places under US, UK or EU embargo or comprehensive sanctions (the OFAC list plus Russia and Belarus) |
| Aster automatic and copy trading (`aster_auto`) | Switching it on, and every automatic open, which RektBull's trade service sends (checked against where the user was last seen) | Aster's own list |
| Hyperliquid automatic and copy trading (`hyperliquid_auto`) | Switching it on, and every automatic open, which RektBull's servers send | Hyperliquid's own list |
| Polymarket (`polymarket`) | Manual trading, wallet set-up, funding and approvals | Polymarket's own list |
| Polymarket automatic entries (`polymarket_auto`) | Switching them on, and every entry, which RektBull's servers send | Polymarket's own list |
| Telegram (`telegram`) | Connecting Telegram from the site, and the Telegram app's pages | No blocks |

- **Automatic trading needs both lists to allow it** (the venue's manual list
  and its automatic one). The venue sees RektBull's server, not the user, so
  these lists are its only check. The user's place is recorded when
  automatic trading is switched on and on each visit, and an automatic open
  isn't sent while it's a blocked place.
- **Telegram** doesn't tell a bot where a user is. Its list applies where the
  user's own device reaches RektBull. A trade from Telegram still needs the
  venue's lists.
- **Meme trading** (the Trade desk, Launches, swaps and orders) has no region
  blocks.

The venues' own lists (each with its source):

- **Hyperliquid:** the United States and Ontario (its Terms of Use), and the
  places under comprehensive US sanctions: Cuba, Iran, North Korea, Syria,
  and Crimea, Donetsk and Luhansk.
- **Polymarket:** its own geoblock list (docs.polymarket.com/api-reference/geoblock):
  - the places it blocks;
  - the places it allows to close positions only, including the US, the UK,
    France, Germany, Italy, Poland, Australia, Singapore and Taiwan;
  - the places its own site limits (Ireland, Japan, the Netherlands, South Korea).

An admin can change any list (country codes such as `US`, region codes such
as `CA-ON` for Ontario), or set it empty, or go back to its default.
Each change needs a reason and is logged (`regions:<venue>`).

- **What a block stops:** opening or adding to a position, leverage and margin
  changes, and new approvals.
- **What it never stops:** viewing markets and your own account, cancelling
  orders, closing positions (reduce-only orders) and taking an approval away.
  A user can always get out.
- **Where the country comes from:** one header, named by `GEO_COUNTRY_HEADER`,
  which the load balancer in front of the app sets. The region within a country
  comes from `GEO_SUBDIVISION_HEADER`, for blocks such as Ontario. No other
  header is trusted, because a browser can send any header it likes.
  - Google Cloud's external HTTPS load balancer: add the custom request
    headers `X-Client-Geo-Location: {client_region}` and
    `X-Client-Geo-Subdivision: {client_region_subdivision}` to the backend
    service. Set `GEO_COUNTRY_HEADER=X-Client-Geo-Location` and
    `GEO_SUBDIVISION_HEADER=X-Client-Geo-Subdivision`.
  - Cloudflare in front, through RektBull's Worker (below, "Cloudflare in
    front"): `GEO_COUNTRY_HEADER=X-Client-Country` and
    `GEO_SUBDIVISION_HEADER=X-Client-Region`, trusted only with the origin lock
    (`ORIGIN_SECRET`); the panel warns when it's missing.
  - Cloud Run's own domain mapping adds no country header. **Until one is set
    up, every venue is blocked for everyone, because the venues' own lists are
    on from the start.** Set the header before switching trading on. The
    panel says so, and shows where your own request was read as coming from.
  - Without the region header, a list naming regions of a country (Ontario)
    blocks that whole country (Canada).
- **Unknown country or region:** when a venue has blocks and the request
  carries no country, it's refused. When the list names regions of the
  user's country and the region is unknown, it's refused too. Blocks fail
  closed.
- Changes reach every server within a minute.

## Cloudflare in front

RektBull sits behind Cloudflare's free plan, in front of Google's load
balancer (docs/DEPLOY.md, "Hosting"). Cloudflare adds DDoS protection, caching
of the static files, DNS, and each visitor's country.

**How it reaches the load balancer.** Cloudflare's free plan can't point a
proxied domain at another host name by itself (changing the Host header is an
Enterprise feature). So a small Cloudflare Worker,
`deploy/cloudflare/worker.js`, forwards each request. Workers are free up to
100,000 requests a day, then $5 a month for 10 million.

**What the Worker adds,** dropping any copy a visitor sent:

- `X-Origin-Secret`: the origin lock. With `ORIGIN_SECRET` set on
  `rektbull-api`, a request without it is refused
  (`src/middleware/origin.js`). Otherwise anyone who found the `run.app`
  address could send a forged country and walk past the region blocks.
- `X-Client-IP`: the visitor's own address (`CLIENT_IP_HEADER`). Without it,
  every visitor would look like one of Cloudflare's addresses, and the limits
  per address (free points, previews, the API's rate limit) would be shared by
  everyone. RektBull reads it only with the origin lock on.
- `X-Client-Country` and `X-Client-Region`: Cloudflare's country and region
  code for the visitor, for the Perps and Predictions region blocks.

**Long runs.** Cloudflare ends a request that gets no answer in about two
minutes. The only run that takes longer, the contract audit, runs on the worker
and the page checks back (`src/payments/backgroundRuns.js`).

**Setting it up**

1. Add `rektbull.com` to Cloudflare (free plan) and move its nameservers there.
   SSL/TLS mode: **Full (strict)**.
2. Make the secret: `openssl rand -hex 32`. Store it as the Secret Manager
   secret `rektbull-origin-secret` and give it to `rektbull-api` as
   `ORIGIN_SECRET` (`--update-secrets=ORIGIN_SECRET=rektbull-origin-secret:latest`).
3. Deploy the Worker (`npx wrangler deploy deploy/cloudflare/worker.js --name rektbull-front`
   or paste it in the dashboard), with the variable `ORIGIN_URL` =
   `https://origin.rektbull.com`, the load balancer (docs/DEPLOY.md, "Hosting"), and the secret
   `ORIGIN_SECRET` (`npx wrangler secret put ORIGIN_SECRET --name rektbull-front`),
   the same value as step 2.
4. Route `rektbull.com/*` and `www.rektbull.com/*` to the Worker, with proxied
   (orange-cloud) DNS records for both (any placeholder target: the Worker
   answers).
5. On `rektbull-api` set: `GEO_COUNTRY_HEADER=X-Client-Country`,
   `GEO_SUBDIVISION_HEADER=X-Client-Region`, `CLIENT_IP_HEADER=X-Client-IP`,
   and `PUBLIC_URL=https://rektbull.com` (x402 payment links use it, since the
   request's own host is the `run.app` address).
6. Check: the admin panel's region card shows your own country and no warning;
   `https://origin.rektbull.com/v1/site` on its own answers "Open RektBull at its own address."
   (403); the Telegram webhook and NOWPayments notifications still arrive (they
   come through `rektbull.com`).

Cloudflare sees the traffic it forwards, so it's listed on the privacy page as
a provider.

To drop Cloudflare later: give the load balancer a certificate for
`rektbull.com` and point the domain at it, switch the two `GEO_…` headers to
Google's (above), and unset `ORIGIN_SECRET` and `CLIENT_IP_HEADER`. No code
changes.

## Dashboard and health

- **Dashboard:** money in (deposits, hosted checkouts, x402), fees paid in
  claimed or moved tokens (counted), runs that worked and failed (failed runs
  are never charged), credits spent and refunded, active Safety Pro accounts,
  AI spend by day (estimated at list prices), and accounts. Each figure names
  the table it comes from.
- **Health:** each background job's last success and failure (`job_runs`,
  written by `src/admin/jobs.js`; "late" when it hasn't worked in three of its
  intervals), alert delivery by channel (sent, failed, overdue), and services
  that errored today or are switched off. Nothing here calls an outside
  service.
- **Cross-chain swap fees:** RektBull's fee per provider (Relay, LI.FI) on swaps
  that arrived, with their volume, those still on their way, and those refunded
  or failed (`crosschain_swaps`); Relay's balance waiting for the fee wallet
  (Relay's API), and LI.FI's older fees in its FeeCollector. **Claim to the fee
  wallet** starts a claim of Relay's balance: the recipient is always the fee
  wallet, and Relay pays only once the fee wallet itself (the owner's hardware
  wallet) signs Relay's message, which the server checks before passing it on.
  Logged in the change log.

## External services

For each service: calls and errors today and over 7 days, the last error (with
any key in it cut out), its fallback, and whether each of its keys is **set or
not set**. The panel never shows a key's value and can't set one: keys stay in
Google Secret Manager, and rotating one is a step in the Google Cloud console.

- **Switch off:** RektBull treats the service as unavailable, exactly as if its
  free plan were used up, so its fallback takes over where there is one.
- **Limit a day:** replaces `PROVIDER_DAILY_LIMITS` for that service. Exits are never refused by it, and other calls
  stop `PROVIDER_EXIT_RESERVE_PCT` (10%) short of it (docs/FREE_TIER.md, "Room for exits"). Switching a service off
  stops exits too.
- **Claude:** a daily AI budget in dollars, and a switch. Over the budget or
  switched off, AI runs are refused before any charge.
- **Test now:** one cheap call (counted like any other) where a service has
  one, with the time it took or why it failed.

## Accounts

Look up a wallet or account number: credits, passes, latest runs, the credits
ledger, watched wallets, agents and alert channels. Each action needs a reason
and is logged:

- **Add credits:** up to $500 an action.
- **Refund a run:** only a run that succeeded and was paid with credits, and
  only once (it shares the ref a failed run's automatic refund uses). An x402
  payment is outside RektBull's ledger.
- **Extend Safety Pro:** 1 to 365 days, from the end of the current pass.
- **Block:** the wallet can't sign in, and its sessions stop working within a
  minute. Admin wallets can't be blocked here.

**Unmatched top-ups** (same tab): transfers to the treasury that look like a direct top-up but weren't credited by
themselves (docs/PAYMENTS.md, "Direct top-ups"): a waiting top-up's exact amount from a wallet that isn't the
account's, or a reported transaction that doesn't pay it. **Credit** adds what arrived to the account the top-up was
made for, once (a transfer already credited can't be credited again); **Dismiss** when it isn't a top-up or you
refunded it from the treasury yourself. Both need a reason and are logged. No money moves here.

## Tools and banner

- **Site banner:** one notice on every page, plain text (escaped), up to 200
  characters, a notice or a warning, an optional link that must be a page on
  RektBull, and an optional end time within 31 days.
- **Airdrops RektBull added:** stop or start offering each one (logged).
- **Hosted crypto checkouts:** the latest 50.
- The weekly digest's drafts and sponsored posts stay on the Research page's
  review section.
