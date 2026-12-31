# Open items before launch

Decisions and work that must be finished before RektBull launches. Each item says what it is, what's recommended,
who has to act, and its status. When one is done, mark it done here, with the PR or date, rather than deleting it.

| # | Item | Who acts | Status |
|---|------|----------|--------|
| 1 | Key storage for the agent keys | Code | Hyperliquid done (PR #186, 14 Dec 2026); Aster's per-account keys built (25 Dec 2026), done once merged |
| 2 | Public contracts repo, main repo private | Code (the split); owner (the visibility switch) | Decided 13 Dec 2026: split; to build |
| 3 | The 0x route fixes (ZX-1, ZX-2, ZX-3) | Code | Done (PR #187, 14 Dec 2026) |
| 4 | The owner checklist | Owner (settings), written up here | To do |
| 5 | The browser signing guard | Code (the guard, the hosting split); owner (the load balancer, the bucket) | Decided 14 Dec 2026: hosting (a), strictness (a). Guard built (part A); hosting split built (part B, in its PR); the owner's part: the bucket and load balancer (docs/DEPLOY.md, "Hosting") |
| 6 | The security thread on PR #182 (`src/routes/signer.js`) | Owner closes it | Fixed in code; thread open |
| 7 | Hardening against a takeover, backend and frontend | Review, then code and owner settings | To do |
| 8 | Automatic GMX copy trading | Code; owner sets up the second fee receiver | Done in code (PRs #218, #223); the owner sets up the second fee receiver |
| 9 | Automatic trading when the account's linked wallet changes; copied-share accounting | Code | Done (PRs #214, #215, #216, #220, #222, #228, #240) |
| 10 | Deleting data while a permission is being made | Code | Done (PR #213) |
| 11 | The contracts tests read live price feeds | Code | Done (16 Dec 2026, PR #193) |
| 12 | Meme order fills failed by a refusal that a node still holds | Code | Done (PR #211) |
| 13 | A budget no-op whose fee is too low to be mined | Code | Done (PR #212) |
| 14 | Launch prerequisites: the audit, the beta, and what each phase needs | Owner (the audit, the beta, the limits); code (the rest) | Planned 16 Dec 2026; to do |
| 15 | Security additions from the launch plan | Code; owner (settings and approvals) | To do |
| 16 | Speed: how soon a copy follows the leader | Code; owner (paid RPCs, a node) | Under way: live copy feeds for Hyperliquid (#196) and Polymarket (#197) |
| 17 | Copy trading on Variational | Owner (asks Variational); code later | Not before launch |
| 18 | Up or Down: short crypto rounds on Polymarket | Code | Done (PR #217) |
| 19 | Trading bots (as 3Commas offers them) | Owner (when, the exceptions, the fee); code | Explored 23 Dec 2026; when to build: to be decided |
| 20 | Live trading charts | Owner (if indicators are wanted) | Done: perps pages, Trade desk and Solana tokens (PRs #237, #241, #243); indicators only if users ask |

## 1. Key storage for the agent keys

Blocks two pieces of work: the Hyperliquid key audit fixes (HK-2 to HK-11, with free keys) and Aster's per-account
agent keys.

**Decided by the owner, 13 December 2026: option B to begin with.** Both Aster and Hyperliquid agent keys start on
envelope encryption. The HSM path (one KMS key per Hyperliquid grant) is kept in the code, idle, so Hyperliquid can be
moved onto it about a month after launch, once there's market traction. Build it so that move is a setting plus the
owner's go-ahead, not a rewrite. VPC Service Controls around KMS (item 4) matter more with this choice.

- **Option A:** Aster agent keys use envelope encryption under one KMS key (about $0.06 a month), and
  Hyperliquid stays on one HSM key per grant. Aster's IP lock means a copied Aster key is useless from anywhere but the
  trade service, so encryption is enough there. A Hyperliquid key has no such lock, and an HSM key never leaves KMS, so
  a breach of the signing service ends when the attacker is removed.
- **Option B:** both on envelope encryption. Cheaper, but a breach of the signing service could then take every
  Hyperliquid key with it. Only with VPC Service Controls around KMS first (item 4).

Either way, CLAUDE.md's key rules ("RektBull's own keys live in Google Cloud KMS"; the Hyperliquid exception's "one KMS
key per grant, never imported") are rewritten to match, and keys stay free to users.

**Built for Hyperliquid in PR #186 (14 December 2026):** `HL_AGENT_KEY_STORAGE=envelope` (the default). Each key is
made by the signing service and kept only sealed under its HSM wrap key (`KMS_AGENT_WRAP_KEY`), in its own schema. It's
opened with one KMS Decrypt per signature and shredded when the grant ends; a shred waits for any signature already
opening that key. The HSM path stays built and idle (`HL_AGENT_KEY_STORAGE=hsm`), so the move later is a setting. The
daily audit matches the wrap key's Decrypts against the signatures logged. CLAUDE.md is rewritten to match.

**Built for Aster, 25 December 2026** (docs/ASTER.md, "Automatic and copy trading"): one key per grant, for one account
for good, made and kept sealed by the signing service on the same keystore (venue `aster`), free. RektBull's one shared
Aster key (`ASTER_AGENT_ADDRESS`, `KMS_ASTER_AGENT_KEY_VERSION`) is gone. The HK-2 to HK-11 fixes carried over: nothing
is signed until Aster lists the key as the account's approved agent (perps only, RektBull's IP lock, ending no later than
the terms); keys are capped per account a day and open at once (with Hyperliquid's); unapproved keys are shredded after
24 hours and a grant's key when it ends (after reading back, with reads only and for at most an hour, any order
whose outcome is unknown); every signature is logged first and matched daily against the wrap key's
Decrypts; the owner's `shred` and `reshred` cover Aster. The user's wallet signs **terms** for the key (EIP-712), which
the signing service enforces on its own reads (`src/signer/aster.js`), and it signs and sends every Aster request (an open in two steps: signed and held, sent only after the trade service's hold is checked again)
itself, from the outbound address it shares with the trade service (the owner's choice, 24 December 2026). Still on
Aster's side, unchanged: perps only, no withdrawals, the IP lock, at most 30 days, revocable.

## 2. Public contracts repo, main repo private

The pages say limits are enforced onchain by audited contracts, so users should be able to read that code. They don't
need the server code.

**Decided by the owner, 13 December 2026: the split.**

- **The plan:** make this repo private, and publish the contracts (`contracts/`) and the Solana program (`solana/`)
  in a separate public repo that matches what's verified onchain (Basescan, BscScan, the Solana program's verified
  build).
- **Code:** set up the public repo's contents and keep it in step with this one (a PR).
- **Owner only:** Settings → General → Danger Zone → Change visibility.
- **Costs of going private:** CodeQL needs GitHub's paid Code Security add-on (about $30 per committer a month) or is
  dropped (Semgrep and gitleaks keep working); CI minutes are no longer free, and our CI is heavy, so expect extra
  minutes or trim what runs on every push; Socket's and CodeRabbit's free plans cover public repos only.

## 3. The 0x route fixes (ZX-1, ZX-2, ZX-3)

From the audit of the 0x route in `RektBullDexBudgets` (PR #167). The contract's own 0x code is sound; the gaps are in
the checks service.

- **ZX-1 (medium, proven on a copy of Base):** the checks service reads only the final recipient and token of a 0x
  route, so someone with the trade service's key could route about 20% of each trade to themselves and still be
  approved. Fix: the checks service fetches the 0x quote itself and approves only that one; the price within 1–2% of
  its own fresh quote, not 20% of DexScreener's; 0x sales only of positions bought through 0x. Correct
  docs/BUDGET_ORDERS.md, which says this can't happen.
- **ZX-2 (medium, proven):** "no 0x buy while a listed venue has a pool" checks a fixed list of pool settings, missing
  some Uniswap v3 and Aerodrome fee tiers on Base and hookless Uniswap v4 pools. Fix: read each venue's pool settings.
- **ZX-3 (low):** an empty pool opened on a listed venue stops copies of a 0x-only coin. Fix: count only pools with at
  least the budget's minimum liquidity.

The most any of these can cost a user is still their budget (the contract's limits hold).

**Built in PR #187 (14 December 2026):** the trade service sends no 0x calldata. The checks service asks 0x for each
trade itself and signs only that, within `CHECKS_ZEROEX_PRICE_GAP_BPS` (1.5%) of its own quote, and signs a 0x sale only
of a position a 0x buy it signed opened (ZX-1). The pools finder (`src/trade/dexBudgetPools.js`) reads every pair
DexScreener lists, at any fee tier, tick spacing or hookless v4 key, and anything it can't read keeps 0x off (ZX-2).
Only a pool at least the budget's depth, measured as the contract measures it, keeps a coin off 0x (ZX-3).
docs/BUDGET_ORDERS.md says what each check does and doesn't guard.

## 4. The owner checklist

Settings only the owner can change. Tick each when done.

- [ ] Hardware security keys (2FA) on the owner's Google and GitHub accounts.
- [ ] No downloadable service-account key files in Google Cloud (an organization policy that forbids them).
- [ ] Required reviews on `main`.
- [ ] VPC Service Controls around KMS, so KMS refuses calls from outside RektBull's own network and a stolen token
      can't be used elsewhere. The biggest single protection, and needed before option B of item 1.
- [ ] Alerts on any KMS signing or decrypting that doesn't come from the service meant to use that key.
- [ ] The signing service (docs/DEPLOY.md): the `rektbull-signer` service account and its signing role, its own
      database user and secret, `SIGNER_CALLERS` (the trade service's account) and `SIGNER_TERMS_CALLERS` (the API's).
      Until `SIGNER_CALLERS` is set, the signing service refuses every request in production.
- [ ] The app's database user is not a superuser and has no `CREATEROLE`, so it can't take over the signing service's
      role.
- [ ] `ASTER_AGENT_IP_WHITELIST` set to the trade service's outbound addresses (Aster automatic trading stays off until
      it is).
- [ ] A small referral payout float, with an alert when it's spent faster than usual.
- [ ] Both live copy feeds on from launch (the owner's decision, 20 December 2026): `POLYMARKET_COPY_STREAM_WS` set
      on the trade service to Chainstack's Polygon WebSocket URL (a secret: the environment's secret settings, never
      the repo; docs/POLYMARKET.md, "The live feed"). Hyperliquid's feed needs no setting. GMX's alerts feed needs
      `RPC_WS_ARBITRUM` on the worker (docs/GMX.md, "The live feed"). Check: the Health tab shows the copy feeds `live`
      once someone follows a trader on each.
- [ ] `HELIUS_SENDER_URL` set on the trade service and the API (a Helius project key, the free plan is enough; a
      secret: the environment's secret settings, never the repo), so Solana fills and budget copies (the trade
      service), and Trade desk trades whose user chose a Sender tip (the API, which prepares and sends those), also go
      through Helius Sender's staked route (docs/PRIVATE_SEND.md, built 21 December 2026). Its tips (5,000 lamports a trade, with Jito's
      about 0.3 SOL a month at 1,000 trades a day) come from the executor's SOL: keep its balance topped up. Check:
      after some fills, the admin panel's Services screen shows `helius-sender` calls and no errors (a refusal in its
      reply counts as one), and the logs have no "Helius Sender didn't take a fill". `sent_via` (`jito+sender`) only
      says which tips the fill carried, not which route took it.
- [ ] The token check's data plans (docs/TOKEN_CHECKS.md, "Owner checklist", checked 31 December 2026): Etherscan's
      free plan is for personal use only, so a paid plan for launch (or Blockscout alone); a `BLOCKSCOUT_API_KEY` (its
      free plan leaves out Base, and Blockscout doesn't serve BNB Chain: a holder source there, or BNB Chain's automatic
      buys keep waiting for GoPlus); GoPlus's terms for keyless commercial use, or a plan; Honeypot.is's written permission
      before `HONEYPOT_IS_ENABLED=true`; RugCheck's confirmation that showing its summary is allowed.

Code side of the same list:

- [ ] GitHub Actions pinned to exact versions (a PR).

## 5. The browser signing guard

Transactions and typed data the user's wallet signs are prepared by the API and signed as sent (`public/common.js`,
`public/trade.js`, and the typed data in `cow.js`, `trade.js`, `evm-orders.js`, `predictions.js`). A
compromised API could ask users to sign an unlimited approval or a Permit2 permit to an attacker; today only the
wallet's own prompt stands in the way.

The guard: every signing path in the browser checks the contract against a pinned list, the function, the spender,
the exact amount, that the recipient is the user, and typed data only for known contracts; it refuses Permit2,
unlimited approvals and `setApprovalForAll`. The site's files are served from a deployment separate from the API, so a
takeover of the API can't replace the guard.

**Decided by the owner, 14 December 2026:**

- **Hosting, option (a):** same domain, split. The load balancer sends `/v1` and the server-rendered pages to Cloud
  Run, everything else to a Cloud Storage bucket only CI can write, and adds `Content-Security-Policy: sandbox` and
  `nosniff` to API responses. About $18 a month.
- **Strictness, option (a):** the general rules (no approvals to unknown spenders, no transfers away from the user, no
  Permit or Permit2 to unknown spenders, the chain must match) plus pinned contracts, with full decoding of 0x and
  RektBull's own contracts.

**Part A, the guard, built:** `public/guard.js` at the two signing choke points in `public/common.js` (`RB.request`,
`RB.solSend`), its pins from `src/pages/guardPins.js`, docs/SIGNING_GUARD.md, `test/signingGuard.test.js`. What it
can't check is listed in docs/SIGNING_GUARD.md; the next step there is a signing-service attestation of each
Hyperliquid automatic key. Follow-up on the Trade desk: a one-by-one run that stops after the trade (a Virtuals or
four.meme sale whose conversion out of VIRTUAL or BNB didn't go out) is submitted and the page says what was left (each
approval, the unsent conversion), but the proposal keeps only the first hash of each step; and a run that stops before
the trade (an approval mined, then the swap refused) cancels the proposal with no hash on it, though the page names the
approval. Keep every transaction a run sent on the proposal, cancelled or not, shown in history with any approval still
to clear, and a "finish the conversion" action that swaps only the unsent leg. Report the trade as soon as its own step
is sent, so a page closed while the wallet is still asked about a later step (a conversion, a four.meme fee) still has
it settled; today the run is reported when it ends. Tried in PR #190 and taken back out, because doing it safely needs:
the trade's position recorded from its own receipt without waiting for the later steps; the later steps' fees
reconciled on their own (a fee step reported after the trade is confirmed, even much later, verified and counted once,
its Points credited then); the early report and the rest each with a request deadline and retries; and the page keeping
any hash not yet acknowledged and sending it again. (The guard's own checks already have deadlines, so a wallet that
stops answering can't hold a run.) Recording the trade's position from its own receipt also fixes a gap already on
main, early report or not: `sentFor` (`src/trade/positions.js`) waits for every reported step to be mined, so a later
sale of the same coin can settle first, find no position to reduce, and the buy then records a holding that was sold;
and the other way round, a sale reported late (its page still checking a conversion, or another tab's buy reported
first) shrinks the cost of a holding bought after it. Settle each account's trades of a coin in the chain's order of
their own transactions (block, then index), whatever order their reports arrive in.
And a four.meme buy paid in BNB whose fee transfer didn't go out (refused in the wallet, or its check ran out of time)
is recorded without the fee; a fee-only step to send it afterwards belongs with the fee reconciliation above.
**Part B, built (in its PR):** the hosting split. CI prerenders the pages into a bucket only Cloud Build writes
(`scripts/build-site.js`, `src/pages/site.js`); the guard, its pins, the stylesheet and every page script are served
under one build's name (`/b/<commit>/…`, kept for good), so a browser can't mix builds; the pins are built from the
committed `deploy/public-settings.json`, and every service refuses to start in production if its own settings would pin
anything else. The pages have a strict CSP (scripts only from the site, nothing inline), what changes after a deploy
comes from `/v1/site` and `/v1/glance` as text, and the API answers everything with `Content-Security-Policy: sandbox`
and takes traffic only from the load balancer. **Owner's part, at first deployment:** the bucket, the backend buckets,
the URL map, the headers and the certificate, docs/DEPLOY.md, "Hosting" (steps 1–8); CI checks the headers before it
uploads the pages.

## 6. The security thread on PR #182

CodeRabbit's finding on `src/routes/signer.js` (CWE-287): when a request carries both identity headers, Cloud Run
checks only `X-Serverless-Authorization` and passes `Authorization` on unchecked, which the caller check read.

Fixed in b503315 (on main): the caller's identity comes only from the token Cloud Run checked, and a request with both
headers is refused (`test/signerRoutes.test.js`). The thread was left open for the owner to read and resolve, as with
every security finding.

## 7. Hardening against a takeover, backend and frontend

Asked by the owner, 13 December 2026: explore every measure that guards against an outside actor taking over
RektBull's systems, on the backend and the frontend, and harden them. Starting points already known:

- **Backend:** the trade service, the signing service, the checks service and the API, and each one's keys,
  service accounts, database roles and secrets; KMS behind VPC Service Controls; alerts on key use from the wrong
  service; the payout float; CI and its secrets (pinned Actions, required reviews); dependencies (Socket, OSV-Scanner).
- **Frontend:** the browser signing guard (item 5); the site's files served apart from the API; the Content Security
  Policy (`src/app.js`); third-party scripts; the Telegram app.
- **Accounts:** hardware 2FA for the owner's Google and GitHub accounts; no service-account key files.

The result is a written threat review with each attack path, what stops it today, and the fix, turned into PRs and
items on the owner checklist (item 4).

## 8. Automatic GMX copy trading

**Approved by the owner, 13 December 2026, with a 0.05% UI fee on automatic orders.** Copies a followed GMX trader, or a
Hyperliquid trader (as Aster does), onto GMX automatically.

- **The permission:** GMX's own subaccounts (`SubaccountRouter`). The user's wallet adds a RektBull key as its
  subaccount once. GMX's contracts then hold it to: orders whose receiver and cancellation receiver are the user's
  own wallet; an expiry (at most 30 days); a most number of orders; collateral only up to the USDC the user approved to
  GMX's Router; execution fees topped up from the user's wrapped ETH, at most a set amount each. Revocable at any time.
- **Not onchain:** the per-trade size, the 24-hour amount, the leverage cap and the markets, kept by the signing service
  against terms the user's wallet signs (as on Hyperliquid); the page must say so. **The most a user can lose:** the margin in their GMX positions plus the USDC and WETH they approved to GMX's Router.
- **The fee:** a second UI fee receiver at 0.05% for automatic orders, open and close, at a loss too (GMX's rate is
  fixed per receiver, so it can't be profit-only); manual orders keep 0.025%. Owner's setup, before it can run:
  1. Pick a second address the owner controls (another Ledger account is fine; it only sets its rate and claims), with
     a little ETH on Arbitrum for gas.
  2. From it, call `setUiFeeFactor(500000000000000000000000000)` (5e26 = 0.05%) on GMX's ExchangeRouter
     (`0x6776c2b52179bc737193de3bc75262681006aa27`).
  3. Set its address and rate in the trade service's settings (names come with the PR).
  4. Claim later from it with `claimUiFees(markets, tokens, receiver)`.
- **Also:** a new exception in CLAUDE.md, like Aster's; the key stored by envelope encryption (item 1); the same
  market-risk opt-ins as the other venues.
- **Built so far (8a):** the signing service's half (`src/signer/gmx.js`, docs/GMX.md "Automatic trading"): GMX keys
  sealed like Hyperliquid's, the terms, and the rules it signs opens, closes, cancels and sweeps by; the second fee
  receiver's settings are `GMX_AUTO_UI_FEE_RECEIVER` and `GMX_AUTO_UI_FEE_TENTHS_BPS`. **8b:** the trade service's half
  (`src/gmx/auto.js`): the grant flow, automatic copies of followed GMX traders (opens, stop-losses, closes sized so the
  user's own position is never closed, from GMX's indexer), sent and read back from GMX's events, and ended keys emptied
  back to the user and shredded; the switch `gmx_auto` and the region list `gmx_auto`. **8c:** copying Hyperliquid
  traders onto GMX (`src/gmx/hlCopy.js`), the page's automatic-trading card and the signing guard's rules for it, exact
  USDC and WETH approvals to GMX's Router, the CLAUDE.md exception, and the browser test. The key's gas is the user's own:
  the float sent from their wallet with the approval, then GMX's top-ups from their WETH; never a RektBull wallet.
  Before it runs: the owner's fee-receiver setup above, and `GMX_AUTO_ENABLED=true`.

## 9. Automatic trading when the account's linked wallet changes; copied-share accounting

Found in CodeRabbit's review of PR #185. An account can unlink its EVM wallet and link another while an automatic-trading
permission the first wallet signed is still on (an Aster grant, a Polymarket Session Key on the first wallet's Deposit
Wallet). PR #185 closed the parts the opt-ins touched: an Aster opening is queued only for the wallet that approved the
key, a market risk is turned on only in a session that wallet signed in to (on Polymarket, the wallet that authorised
the Session Key), and a copy's close is sent only in the Aster account the copy was opened in. What's left predates it:

- Hyperliquid's copy close (`copiedSize` in `src/hyperliquid/auto.js`) doesn't yet check, as Aster's now does, that the
  copy was opened under a grant for the same wallet: after a replacement grant for another wallet it could be sized from,
  or read the opening back through, the new wallet. Reduce-only limits it to closing, never opening.
- Polymarket counts what copying bought per follow and outcome, across Session Keys: after the account authorises a
  different Deposit Wallet, a copied sale could count shares bought in the old one (capped by the new wallet's own
  balance), and sell the new wallet's own shares of that outcome. The fix: keep the tally per Deposit Wallet.
- Aster's direct automatic-order route (`queue` in `src/aster/auto.js`) checks the linked wallet only for openings: after
  a wallet change, the account can still ask for a reduce-only close in the old wallet's Aster account (of any
  position there in a market the grant covers, a thin one included), under the old grant while it's on. Reduce-only: it can only close, never open
  or move money.
- An Aster opening queued before a wallet change is still sent after it, in the old wallet's account, while the old
  grant is on: the worker re-reads the grant and the follow before sending, not the account's linked wallet.

- Also without a wallet change (CodeRabbit, same review): Polymarket's tally of copied shares subtracts only the sales
  copying made. If the user sells copied shares by hand and later buys the same outcome themselves, a trader's later
  exit could sell those shares (in any book, thin or deep). The fix: cap what copying sells at the shares copying bought
  that the wallet still holds since the last copied buy, reading the wallet's own trades (Polymarket's data API) for
  sales copying didn't make, and say on the page that selling copied shares by hand ends copying's claim to them.

- Also without a wallet change (CodeRabbit, a later review), on Aster as on Hyperliquid: a copy's close is sized from what
  copying filled, less its closes and its own stop-loss and take-profit. If the user closes the copy by hand and opens
  their own position on the same side before the trader exits, the trader's exit could reduce that position (by at most
  what the copy filled; reduce-only, so never opening one). The fix: at the trader's exit, read the account's trades since
  the copy opened (Aster's and Hyperliquid's own fills) and count a close the copy didn't make as closing the copy first.

  **Built (22 December 2026).** On both venues, a copy's close now counts what else reduced the position since the copy
  opened as closing the copy first: the user's own closes, or a liquidation. These are read from the account's fills
  (`userFillsByTime` on Hyperliquid, `fillsSince` in `src/hyperliquid/auto.js`; `userTrades` on Aster, `tradesSince` in
  `src/aster/auto.js`, a new read-only relay action of one market, at most 7 days and 1000 trades a read). What's left to
  close is only what copying opened and nothing else closed, so the user's own position is never closed. If those fills
  can't all be read, the close waits rather than being sized from part of them. The fills are counted from the copy's
  own first fill (found among them by its order id), not from when it was queued: what the user traded in between was
  their own position's (CodeRabbit's review of #215). Before this, Hyperliquid refused the
  whole close after any such reduction, and Aster didn't look. Tested in `test/hlAutoLimits.test.js` and
  `test/asterAutoResult.test.js`, which fail without the count.

- When a copy's close is refused because the copy was opened in another wallet's Aster account (PR #185), the copy is
  already marked closed in the copy ledger (it's marked when the close is queued), so it isn't tried again: the user is
  told, on the order, to close it in that account. The wallet-change fix below makes this unreachable.
- The last read of the follow and the grant is taken just before each automatic opening is sent (Aster: before its
  margin and leverage and again before the order; Polymarket: before each of a pass's trades, and again before a
  thin-book copy; CodeRabbit on PR #185). A stop that lands after that read, while that one order is being priced and
  sent (a read of the book, then the venue's call), doesn't stop that order; the next is read again. Closing it fully
  needs the stop and the send to share a lock held across the venue's call; the stop's own close then follows the order
  as usual. The order's own limits (per order, 24 hours) apply either way. On Aster, an opening that fills in that
  window then gets its stop-loss and take-profit (reduce-only, separate orders, not read again), which can rest after
  the stop; they only protect that position, and the same lock (with the stop cancelling open orders after it) closes
  this too.

  **Built (22 December 2026).** The last read of the key (and the copy's follow) is now held, `FOR SHARE`, until the
  venue answers: on Polymarket until the order is answered (`withKeyHeld`), on Aster until the opening and its
  stop-loss and take-profit are placed (`withGrantHeld`). A stop, a follow stopped, or a wallet change that lands
  meanwhile waits for that one order, at most Polymarket's 15-second post or Aster's order and its exits, and nothing
  is signed after it. An opening placed just before a stop keeps its stop-loss and take-profit, as any earlier opening
  does. A hold whose connection is lost no longer holds its rows, so it's checked (`alive`, `db.holdTx`) after every wait
  before signing (a Polymarket order's hash write, an Aster order's key read and signature log) and again just before
  posting, and nothing is signed or sent once it's lost (CodeRabbit, thread 5027242496); that check is bounded
(`db.HOLD.probeMs`, 2 seconds; no answer counts as lost) and the server ends a hold left idle past `db.HOLD.idleMaxS`
(90 seconds, `idle_in_transaction_session_timeout`), so a half-open connection can't keep a stop waiting until TCP gives
up; a Polymarket copy's read lease is checked after it, last before the post; an Aster opening holds the grant before the
  follow, the order a wallet change ends them in, so neither waits for the other; a Polymarket copy is sent only with the
  follow settings it was priced by; and the key's CLOB credentials are loaded before the hold (#216 review). Tested in `test/polymarketAuto.test.js`, `test/polymarketCopy.test.js` and `test/asterAutoResult.test.js`; with
  the hold removed, the stop no longer waits and those tests fail. Each hold's own database client comes from a small pool of its own
  (`db.holdTx`, at most 4 per service), while its writes (an order's hash, kept before signing) go through the main one:
  holds can't take the clients those writes need, and wait for each other (`test/holdPool.test.js`). A hold only reads
  and locks, so a COMMIT that fails after the order is answered loses nothing: the answer stands (a confirmed buy, or
  an Aster opening and its exits, is recorded as such, not unknown). An Aster opening whose outcome Aster didn't settle
  stays unknown, and is read back. **Still open:** where the API runs in the same process as the senders (the
  all-in-one role; production runs them apart, docs/DEPLOY.md), requests that wait for a held row could take every
  main-pool client, and the hold's own writes (an order's hash, Aster's signature log) would then wait for them: both
  stall. The fix is for a hold's own writes to use a main-pool client it takes before it holds anything, passed to
  each of them (the Polymarket hash and fence writes, Aster's `logSignature` and usage writes), never by context: work
  a hold merely starts (a revoke it triggers) must not queue on that client (#216 review).

- Polymarket's AI entries (`place` in `src/polymarket/auto.js`) use the Session Key as read when the entry was
  planned; copies now read it again just before signing (PR #185), the AI's entries don't yet. The fix: the same
  re-read before `sendAsSession`.

  **Built (22 December 2026)**, with the hold above: an AI entry reads the key, and whether it takes the AI's entries,
  just before signing. One stopped since the entry was planned signs nothing, and the entry says why. Tested in
  `test/polymarketAuto.test.js`, which fails without the re-read.

- A copied Polymarket sale that fails on a read (the positions, the key, the thin-books choice) isn't tried again: it
  sells nothing, and the user is told to sell it on the page themselves. The fix: try a failed exit again on the next
  pass, for as long as the trader's sale is recent, with the same checks.

  **Built (23 December 2026)**: such a sale (one that failed on a read of the follow, the key, the user's positions or
  trades, or the thin-books choice, or whose hold couldn't be started or was lost, before anything was signed; one whose
  settings changed while it was priced; one sized over 5 seconds before it would go out, checked after the hold's waits
  as well as before them) is tried again every 30 seconds, under the trader's lease, with the same checks, while the
  trader's sale is recent enough to copy and they haven't traded that outcome since (by trade time, #220 review) (`retrySales` in `src/polymarket/copy.js`, docs/POLYMARKET.md). It takes over the same copy order, so a trade is
  still copied at most once. Tested in `test/polymarketCopy.test.js`, which fails without each part of it.

The fix for the wallet change: when the linked EVM wallet changes (`siwe.unlinkWallet`, `siwe.linkWallet`), end that account's Aster grant,
Hyperliquid grant and Polymarket Session Key and stop its automatic follows, as a revoke does (queued closes still go
through), and say so on the page before the user confirms the change.

**The wallet change: built (22 December 2026).** A wallet is linked only into an empty slot, so a change is always an
unlink first. Unlinking the EVM wallet (`siwe.unlinkWallet`) now checks what that wallet approved (`walletChange.whatEnds`):
the Hyperliquid, Aster and GMX grants, the Polymarket Session Key, the Hyperliquid and Aster follows, and Polymarket and
GMX follows that copy automatically (GMX's since the sign-in audit, SI-7: before, it ended only at its next send). Unlinking either wallet also names the Telegram chats its sessions linked and "Trade from Telegram" if one switched it on (`walletChange.telegramEnds`, since the sign-in audit's follow-up), and turns them off. With any of them on, it's refused (409 `ends_automatic`) with a message naming them. The page
shows that message in a confirmation dialog and unlinks only once the user confirms (`confirm_ends`, which names the
wallet and the list shown: if either has changed by then, it's asked again). Then
`walletChange.end` ends them all in the unlink's own transaction, with the account row locked, as a revoke ends them:
grants and the key revoked, queued orders not yet sent cancelled, follows stopped. Polymarket follows go on with
copying by hand only. Positions and orders on the venues stay in the old wallet's accounts, and the message says to stop
each one on its page first to remove RektBull's key there too. This closes the four wallet-change gaps above: a copy's
close under a later grant, Polymarket's tally across Deposit Wallets, Aster's reduce-only close in the old account, and
an opening queued before the change. It also makes the refused-close case unreachable. Tested in
`test/walletChange.test.js`, which fails with the ending or the question left out. Polymarket's tally is now also kept
per Deposit Wallet, as this item asked (`copiedShares` and `buyPending` take the Session Key's wallet). A copied sale
counts only what copying bought in that wallet, even if a follow is later switched back to automatic under another
key. Tested in `test/polymarketCopy.test.js`, which fails without it. A grant or Session Key that's being recorded
while the unlink commits (sent to the venue before, saved after) is refused: `walletChange.stillLinked` checks, in the
writer's own transaction with the account row locked, that the wallet that signed is still the account's (Hyperliquid
and Aster `grant`, Polymarket `auto.start`; CodeRabbit's review of #214). The parts of this item that don't need a
wallet change are still to build.

**Hand sales on Polymarket: built (22 December 2026).** A copied sale's claim is now what copying bought, less what
the user sold of that outcome by hand since, in that Deposit Wallet. The wallet's history in the outcome is replayed in
order from copying's first buy there (`claims` in `src/polymarket/copy.js`): copied buys add to their follow's claim,
copied sales Polymarket answered as filled take off it, and every other sale the Data API shows for the wallet is the
user's, taken off the claims at that moment, shared between follows in proportion. So a hand sale counts once, against
copying's shares first, and only against those copying held then; copying never sells the user's own shares, even after
they bought the outcome again themselves. An unresolved copied sale counts as the user's (it can only lower a claim),
and the replay runs whatever the positions read shows (CodeRabbit's review of #214). When nothing is left to claim, the copied sale is skipped and the user is told why. A trades
read that can't be completed fails the sale with a message, as a failed positions read does. The page's copy terms say
that selling copied shares by hand ends copying's claim to them. Tested in `test/polymarketCopy.test.js`, which fails
without the cap.

## 10. Deleting data while a permission is being made

Found in CodeRabbit's review of PR #185. Deleting an account's data (`deleteMine` in `src/privacy/myData.js`) is refused
while a trade permission, an open order, a Hyperliquid or Aster grant or a Polymarket Session Key is on, but
it checks before its own transaction: one being made at that moment (an Aster grant request already sent, a Polymarket
authorisation that later turns its pending key on) can be saved after the check, and the deletion goes ahead with it
on. The fix: take a lock on the account row in the deletion's transaction, run the checks inside it, and have every
path that makes a grant, permission, key or order take the same lock (or refuse when the account's data was deleted).
The same goes for anything else the deletion clears: a Polymarket copy follow saved during it (even one that copies by
hand, with no key) keeps its label and, if chosen, its thin-books choice and the wallet that accepted it; following,
and saving a follow's settings, must take the lock too.

**Built (22 December 2026).** `deleteMine` now locks the account row (`FOR UPDATE`) in its own transaction and runs every
check inside it. Grants, permissions, Session Keys, orders and follows are all saved with a foreign key to the account,
and that insert takes a key-share lock on the account row, which waits on the deletion's. So one being saved as the
deletion starts is either seen by its checks (it committed first: refused) or saved after the deletion commits, as
something done since; no creating path needed a lock of its own. Two paths don't insert. An order going from prepared
to open: the deletion locks the account's order rows and reads their states, so one opened meanwhile refuses it, and
one opened after finds its row gone. Saving a follow's settings writes only an active follow, and the deletion's own
update re-reads the row it waited on, so a save is either cleared by the deletion or finds the follow stopped. A
Polymarket Session Key that is still pending already refuses the deletion. Tested in `test/privacy.test.js`: an Aster
grant saved, and a Solana order opened, while the deletion waits. Each test fails on the old code, and the order test
fails with the order lock left out.

## 11. The contracts tests read live price feeds

**Done (16 December 2026).** Found on PR #191's CI (a run on commit 5e8503d; it passed on the next commit), and again on
PR #192's (twice on 601a6e6, on cbBTC/USD and then WETH/USD). `contracts/test/routerDeploy.test.js` checks the deploy
script (`scripts/lib/routerDeploy.js`) on copies of each chain at its latest block. The cause wasn't a slow feed:
Hardhat loads every test file at the start of the run, in one process, and the copy of Base was made when that file
loaded. A copy's clock keeps time with the wall clock while its feeds stay as they were copied, so by the time the Base
tests ran (about 20 minutes later in CI) a feed updated 12 minutes before the copy looked 32 minutes old, past its
30-minute `maxAge`. The fix: the copy of Base is made in the Base tests' `before()`, as Ethereum's and Arbitrum's
already were, so it's seconds old when the feeds are read. Pinning a block instead wouldn't work on the free RPCs:
Ethereum's, Arbitrum's and Robinhood Chain's don't serve old state. The deploy script's own age check stays as it is: a
real deploy should refuse a stale feed.

## 12. Meme order fills failed by a refusal that a node still holds

Found by CodeRabbit on PR #191 (review 6346775760). When the usual way refuses a meme order fill
(`sendPublicly` in `src/trade/memeOrders.js`), every later fill from the executor on that chain is marked failed and
filled again with fresh nonces. A later fill the chain's node already holds can still land once the gap is filled,
while its row is failed and outside the receipt scan. The router never fills more than the order signed, and its
read-back records the order's filled amount. But that fill's delivery, its notification and its Points credit aren't
recorded. This was possible before the private-send recovery work. Its public retry (after an RPC that couldn't be
reached) makes it a little more likely. The fix: for 30 minutes, also read the receipts of fills failed this way, and
record any that landed.

**Built (22 December 2026).** A fill failed this way (the refused one, and the executor's later ones it failed) gets
`recheck_until`, 30 minutes on (migration 100). Until then the confirmation pass (`confirmFills`) reads its receipt
again; one that landed with its order's Filled event is recorded as any fill (`record`): its delivery, the router's
filled amount, its alert and its Points rebate, once (only while the row is still failed). Reverted, or holding no
fill of its order, it's read no more. The failure and its `recheck_until` are one write; the router's filled amount is
read before anything is written, and the fill and its order are written in one transaction, so a read or write that
fails leaves the fill due its recheck (CodeRabbit on PR #211). A receipt that can't be read holds the chain's other fills
to the next pass, as for a sent fill. Tested in `test/memeOrders.test.js` (step 9).

## 13. A budget no-op whose fee is too low to be mined

Found by CodeRabbit on PR #192 (review 6351409949). A no-op put at a budget trade's nonce
(`noOpFor` in `src/trade/privateSend.js`) is signed once, at the higher of the network's fee then and 30% above the
trade's fee (only the latter if the network's fee can't be read), and the same bytes are sent again at each pass. If
fees rise, or the network's fee was already above that, and neither the trade nor its no-op is mined, the no-op keeps
the nonce held after the 2 hours, and the executor's later trades (exits included) wait behind it until fees come
back down. That's on purpose: reusing the nonce while a signed transaction may still land isn't safe. Nothing
re-prices it, though, and nothing alerts the owner. The fix: after a set time unmined, re-sign the no-op at the same nonce with a higher fee (as the
payouts' **Speed up** does), within the chain's fee ceiling, record it before it's sent, and alert the owner if it still
isn't mined.

The same stuck no-op also keeps its trade in the confirmation passes' scan (the oldest 100 sent trades per chain each pass, found
by CodeRabbit on PR #192, review 6351890449): enough of them would crowd newer trades out of it. Re-pricing them fixes
both; until then, the alert above should also say how many trades are held this way.

**Built (22 December 2026).** A no-op not mined 10 minutes after it was signed (`noop_at`, migration 101) is re-signed
at the same nonce, 30% up and at least the network's fee (`noOpFor`'s `over`), recorded before it's sent, the one it
replaces kept in `noop_prev` (the confirmation pass reads each for a receipt: any of them landing ends the trade). Never
above the chain's ceiling (`NOOP_MAX_FEE_GWEI_<CHAIN>`, `noOpCeiling`), and only when both fees rise the 10% a node needs;
past it, the owners are alerted (`noOpStuck`, kind `budget_noop`, at most once a day per chain and nonce) with how many
of the executor's trades on that chain wait behind it and how many are held by a no-op of their own, and the last one is
sent again. Re-pricing is tried again 10 minutes on, not every pass. Meme and DEX budgets alike (they share the
executor). Tested in `test/dexBudgets.test.js` (the raises, the ceiling, the alert, an earlier no-op mined) and
`test/memeBudgets.test.js`.

## 14. Launch prerequisites

From the launch plan written on 16 December 2026 (the owner's request). Launch is phased by switching on what's built,
each phase behind a gate:

- **Phase 0, before launch:** finish the build queue (items 1, 2, 7 to 10, 12, 13, 15 and 16, and automatic GMX copy
  trading, item 8), the external audit, the owner's setup (item 4, item 5's hosting, every fee receiver and builder
  code, contracts deployed from the hardware wallet and verified), the legal review (docs/LAUNCH_PLAN.md section 7), and
  a closed beta of 20 to 50 invited users with small limits.
  **Gate:** every audit finding fixed or accepted, the owner checklist done, the beta clean for two weeks.
- **Phase 1, launch:** everything the user signs, on every venue; automatic trading only on Solana budgets and
  Hyperliquid, with low limits; invite-only, through referrals. **Gate:** four weeks with no high-severity issue, and
  the copy delay measured (item 16).
- **Phase 2:** higher limits; automatic Polymarket, Aster and GMX, one at a time; copies sized as a share of the
  leader's position, with the user's own take-profit and trailing stop (neither is built). **Gate:** each venue stable
  for two weeks, and the owner's approval of automatic cross-venue triggers.
- **Phase 3:** cross-venue triggers (alerts and one-tap trades first), fund-once top-ups through cross-chain swaps to the
  user's own wallets (never a shared deposit balance). RektBull sells no plans or passes (the owner, 26 December
  2026): it's paid by fees on results only.

**The external audit** (docs/AUDIT_BRIEF.md): nothing may hold real funds until it's done. It covers the Trade Router's
H-1 fix, the Safe Module (never audited), the Meme Router, the Meme and DEX budgets with the 0x
route, and the Solana order program (perhaps a separate Solana firm). Owner: book it; code: freeze the commit.

**Owner's decisions:** the region everything runs in, before the first deploy (docs/DEPLOY.md, "Choosing the region"; none
chosen yet), with the lawyer's view on where RektBull is incorporated; the launch date and audit firm(s); Phase 1's per-trade and 24-hour limits and the beta's size;
the circuit breaker's ceilings and the separate project for the signing service (item 15); whether to fund a
Hyperliquid node (item 16); whether proportional sizing and the user's own exits on copies come before launch or in
Phase 2.

## 15. Security additions from the launch plan

Beyond item 7's threat review, which these feed into.

Before launch:

- [ ] **The domain locked:** registrar lock, DNSSEC, CAA records naming only Google's certificate authority, hardware 2FA
      on the registrar account (owner).
- [ ] **An automatic circuit breaker:** a platform-wide hourly ceiling on automatic openings per venue; crossing it turns
      the `auto_trading` emergency stop on and alerts the owner. Exits, cancels and revokes stay open (code; the
      ceilings are admin settings, approved by the owner).
- [ ] **Only CI-built images run:** Binary Authorization on Cloud Run (owner).
- [ ] **The signing service in its own Google Cloud project**, with its keys, so a breach of the API's project can't
      reach them (owner approves; code updates docs/DEPLOY.md).
- [ ] **Our contracts watched onchain:** the worker reads our contracts' events and our keys' transactions, and alerts
      the owner on an unknown caller or a trade the trade service didn't send (code).
- [ ] **An incident runbook,** rehearsed in the beta: who pauses what, how users are told, how keys are rotated (code
      writes it; owner rehearses).

After launch:

- [ ] A bug bounty, once the audit report is public.
- [ ] Monitoring for lookalike domains and impersonating bots, with one official links page.
- [ ] Hyperliquid moved onto HSM keys (item 1; a setting), once RektBull has some traction. Each HSM key is a billed
      KMS key version, so with the move comes its fee (the owner's plan, 22 December 2026): $3 a month for each
      automatic-trading approval, paid in RektBull Points. Built with the move, not before: a Points use the CLAUDE.md
      fee clause and docs/POINTS.md name, shown on the page before the user approves.
- [ ] A secrets rotation schedule and a quarterly review of IAM roles.

## 16. Speed: how soon a copy follows the leader

Hyperliquid and Polymarket copies (and Aster's copies of Hyperliquid traders) are placed 15 to 30 seconds after the
leader's trade: each trader is read every `HL_COPY_POLL_MS` or `POLYMARKET_COPY_POLL_MS` (15 seconds), and Hyperliquid's
WebSocket allows only 10 users per IP. Budgets on Solana, BNB Chain and Base are pushed over WebSocket where
`RPC_WS_<CHAIN>` is set. The trade service runs every venue in turn in one pass every `TRADE_TICK_MS` (15 seconds), so a
slow venue holds up the rest.

Before launch:

- [ ] **Each copy's delay measured:** when the leader traded, when we saw it, signed, sent and filled; the median and
      slowest for the owner, the typical delay on each copy page. Started: the Health tab shows, over 7 days, the median
      and 90th percentile from the leader's trade to RektBull seeing it (by how it was seen) and to the automatic copy
      being placed, for Polymarket (PR #197) and Hyperliquid (PR #196). Still to do: the signed, sent and
      filled steps, and the typical delay on each copy page.
- [ ] **A loop per venue**, so a slow venue delays only itself.
- [x] **Hyperliquid copies read every 5 seconds**, within its request limits, only for traders someone follows.
      Replaced by the live trades feed (PR #196): Hyperliquid's public per-market trades WebSocket names
      both sides of each trade, so a followed trader is read the moment they trade, and copies go out about a second
      or two after; the 15-second read stays as a 30-second backstop.
- [x] **Polymarket copies from a live feed** (PR #197): the exchanges' `OrderFilled` logs on Polygon, filtered to the
      followed wallets, start a read the moment the fill's block is in, and the copy goes out once the Data API has the
      trade, about 1 to 3 seconds after it; the 15-second read stays as a 30-second backstop. Needs
      `POLYMARKET_COPY_STREAM_WS` (Chainstack's Polygon WebSocket URL, owner). The same PR fixed reads the Data API's
      CDN could serve up to 5 minutes stale.
- [x] **GMX alerts from a live feed** (20 December 2026): GMX's EventEmitter logs on Arbitrum
      (`PositionIncrease`, `PositionDecrease`), filtered to the followed traders, start a read of their positions at
      once, so an open or close is alerted a few seconds after GMX executes it (3 to 5 s on a free public node) instead of 0 to
      20 seconds;
      the 15-second read stays as a 60-second backstop. Needs `RPC_WS_ARBITRUM` (the Wallet Tracker's, owner).
- [x] **Polymarket copies from the onchain fill** (20 December 2026): the `OrderFilled` log itself says the side, the
      outcome's token and the amounts, so the trade is recorded and copied at once, its market named through Gamma,
      without waiting the 1 to 3 seconds for the Data API, which then checks each fill (`confirmed_at`; a fill it
      never shows is named on the Health tab). `POLYMARKET_COPY_FROM_FILLS` = `false` goes back to waiting for it.
- [x] **Wallet Tracker sooner** (20 December 2026): pushed EVM logs gathered 250 ms instead of 750 on Base, Arbitrum
      and BNB Chain; followed Solana wallets on a second Yellowstone stream of their own at "processed" (about half a
      second before "confirmed"), the shared stream kept as their backup; a sale seen there sells copies only once it's
      confirmed. Within Chainstack's $49 tier (two streams).
- [ ] **Paid WebSocket RPCs** on Solana, Base and BNB Chain for the wallet stream, on Arbitrum for the wallet stream and GMX's
      feed, and on Polygon for Polymarket's copy feed (owner; item 4).

After launch:

- [ ] Our own non-validating Hyperliquid node, streaming every fill, for copies within about a second (owner funds it).
- [ ] Where the trade and signing services run, refined by measured delay within the regions the venues allow (no
      region is chosen yet; it's chosen before the first deploy: docs/DEPLOY.md, "Choosing the region").
- [ ] Cloud CDN on the site's bucket.
- [ ] A Geyser or gRPC Solana feed, if the measured delay shows the WebSocket is the bottleneck.

## 17. Copy trading on Variational

Asked by the owner, 16 December 2026: Variational's Omni, perps on Arbitrum with USDC margin, quoted by one market
maker (its OLP) rather than an order book. **Not before launch**, from its docs as of 16 December 2026:

- No builder code, integrator fee or UI fee, so RektBull would earn nothing but its referral share (5% of referred
  users' spread, after $1M of our own volume).
- Its API keys sign every request and have no documented trade-only scope or agent signer: RektBull would have to hold
  the user's full key, which CLAUDE.md forbids.
- Its trading API is in early access, mainnet "rolling out soon", with breaking changes expected.
- No public data on other traders, so we could only copy Hyperliquid traders onto it, as on Aster.

For it: more than 550 markets (equities, commodities, FX, pre-IPO), no trading fees for users, the same chain and margin
as GMX, users' margin in their own onchain pool with withdrawals only to their linked wallet, and four audits. **What
would change the answer:** a trading API on mainnet, a key that can trade but never withdraw, an integrator fee, and
per-trader data. Owner: ask Variational's team about all four (the address on its API page).

## 18. Up or Down: short crypto rounds on Polymarket

Asked by the owner, 22 December 2026: a page for betting whether BTC, ETH, SOL and other coins go up or down over a
short round. **Built on Polymarket's own crypto up/down markets**, not RektBull's own pools: the user's wallet signs each
order through the Polymarket desk as now, with RektBull's builder code (`POLYMARKET_BUILDER_CODE`, fills only), and
winnings are claimed through the usual redeem (its 10% profit share). Polymarket is the operator, its books are deep,
and nothing new holds user money. A pool of RektBull's own would hold user funds in a contract, need a price feed, its own
audit, and likely a gambling licence; not planned.

- **The page:** a coin and a round length, the round's countdown, its price to beat and the live price, Up and Down at
  their prices, one tap with a stake in pUSD, the user's open rounds and results. The page says plainly that a round
  is close to a coin flip and the stake can be lost in minutes, and shows Polymarket's own fee on these markets
  with RektBull's before each bet. Region rules and the signing guard as on the Polymarket desk.
- **Before building:** check the markets Polymarket lists now (coins, round lengths, how each resolves, its source) and
  its fees on them.
- **Order (decided 22 December 2026):** after items 12, 13, 10 and 9 (smaller fixes about recording and permissions),
  before items 8, 1, 2, 7, 15 and 16. It adds no new kind of risk, so launch doesn't wait on it.

## 19. Trading bots (as 3Commas offers them)

Asked by the owner, 23 December 2026: could the terminal offer 3Commas-style bots? **Yes for most of them, but not
3Commas' way**: 3Commas holds users' exchange API keys and trades their CEX accounts, which CLAUDE.md forbids (and in
late 2022 a large set of its users' keys leaked). Built on RektBull's own rails instead, from a read of
docs/MEME_ROUTER.md, docs/SOLANA_ORDERS.md and docs/HYPERLIQUID.md on 23 December 2026. **When to build each is to be
decided.**

| Bot | How it fits | What it needs |
|---|---|---|
| SmartTrade (take-profits in steps, stop-loss, trailing) | Mostly built: the Meme Router's and the Solana order program's exits, and the perps pages' stop-losses and take-profits | Polish only |
| Spot DCA (a first buy, more buys as the price drops, a take-profit on the average) | Orders the user signs up front on the Meme Router (Base, BNB Chain) and the Solana order program: each further buy a limit order at its level; each level's size is fixed, so the average after each fill is known when signing, and the user signs one take-profit per fill state. Worst case stays "filled at the user's own price" | No new exception, no contract change |
| DCA over time ("$50 of X every day") | The same: N signed orders with staggered `validAfter`, each with the user's highest price | No new exception |
| DCA on perps (Hyperliquid, Aster, GMX) | The same agent keys, terms and limits; the orders are the immediate-or-cancel kind those keys already place | Owner: widen those exceptions (they name the AI's and copy trading's trades) to bots the user sets up |
| Signal bots (a TradingView alert opens or closes) | On perps: a webhook with a secret per bot, idempotent and rate-limited, into the automatic order path, checked against the user's signed terms. On spot it would need the budget contracts | Owner: the same widening; the fee below |
| Grid | Hard. A router order counts its fills up to `amountIn` and can't be refilled, so a running spot grid needs re-signing or a contract change (refillable orders, then an audit). On Hyperliquid it needs resting orders, which its exception doesn't allow (every automatic order is immediate-or-cancel within `HL_AUTO_PRICE_BAND_BPS`) | A contract change and audit, or a wider Hyperliquid exception |
| CEX API keys, options bots | Not compatible with CLAUDE.md | Not planned |

- **Fees:** no subscriptions (no recurring pulls). The fees on fills already there: the routers' 1% on spot, the
  builder and UI fees on perps. **Owner to decide:** is a bot the user sets up a trade "the user decides" (0.025% on
  perps) or one "RektBull decides" (0.05% to open, 0.10% to close at a profit)? A prepaid "Bots pass" is another way.
- **Before building spot DCA:** check that the Meme Router fills an order between two of its base assets (USDC to
  WETH, for "buy ETH every day"), and how many signatures a long ladder asks of the user.
- **Recommended order:** spot DCA (by price steps and over time) first; then perps DCA and signal bots, once the owner
  has widened the exceptions and chosen the fee; grid only if users ask for it.
- **When:** to be decided with the owner, with item 20, once the open PRs (#224, #225, #226, #228) are merged.

## 20. Live trading charts

Asked by the owner, 23 December 2026: are there live trading charts on the terminal? Then only on the token page
(GeckoTerminal's candles, drawn by RektBull, refreshed while in view). The owner chose charts before trading bots
(item 19), 24 December 2026.

**Built, 24 December 2026: the perps pages** (docs/CHARTS.md). Hyperliquid, Aster and GMX each have a candle chart of
the market picked (1 minute to 1 day), from the venue's own API, with the user's entry, liquidation price (not on GMX),
stop-losses, take-profits and open orders drawn on it; refreshed while the page is in view, and on Hyperliquid the last
candle follows the mark price between reads. Drawn by RektBull's own `public/chart.js` (the token page's drawer, shared),
not TradingView's library: no third-party chart code beside the signing guard.

**Built, 24 December 2026: the Trade desk.** The token entered gets the token page's candle chart under its address (Base,
Ethereum, Arbitrum and BNB Chain; on other networks the chart says which it covers), with a buy's chosen stop-loss and
take-profit drawn where they'd be if it filled at the last price.

**Built, 24 December 2026: Solana tokens** on the token page and the Trade desk (docs/CHARTS.md): GeckoTerminal's
Solana pools, the mint kept as given (base58 is case-sensitive). The token page shows a Solana token's price, chart, live
trades, links and top holders (Solana RPC, each by its owner); no creator, launchpad or GoPlus flags there yet, each
saying so. Solana coins on Launches, Graduation Watch and the Wallet Tracker link to it.

**Still open, only if users ask:** indicators or drawing tools: TradingView's Lightweight Charts as one vendored file, or
Advanced Charts (licensed on application).
