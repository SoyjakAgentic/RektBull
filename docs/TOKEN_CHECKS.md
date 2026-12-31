# Token check sources

RektBull's token check (`src/services/tokenRisk.js`, through `src/services/dueDiligence.js`) runs before every buy,
whether the user signs it on the Trade desk or RektBull decides it: the sniper, the budgets' copy buys, and the checks
service's second key. This page lists where each part of the check comes from, what stands in when a source doesn't
answer, and what each source costs. Every flag names its source, and a part that couldn't run says why.

## The sources

| Part | Source | When | Free plan |
|---|---|---|---|
| Buying it and selling it back (EVM), with its taxes | 0x's price endpoint | Every check | Free key |
| Verified source, its name, whether it's a proxy, the owner powers by function name | The explorer (Etherscan, then Blockscout PRO, then the chain's public Blockscout) | Every check; a verified source is kept 3 days (an address's code can't change), an unverified one an hour | Free keys; see "Owner checklist" |
| The owner, whether it's renounced, the ERC-1967 implementation | The RPC | Every check; a proxy's implementation is read from the slot every time, never kept | Your RPC plan |
| Owner powers by selector | The deployed bytecode (RPC): the 4-byte values its code pushes, matched against the common signatures of mint, balance-setting, pause, blacklist, fee, limit and trading switches (`POWER_SIGNATURES`) | Every check; flagged only when the source can't be read: unverified, or a verified proxy whose implementation isn't (verified, the ABI says the same by name, balance-setting included) | Your RPC plan |
| Who holds the powers (roles, Safes, timelocks) | The explorer's role logs, each confirmed with `hasRole` | When the source is verified | As above |
| Honeypot, tax and owner-power flags, holders, LP locks | GoPlus | Every check | Keyless (see "Owner checklist") |
| The largest holders, standing in for GoPlus's | RektBull's own read: Blockscout's holder list (the 50 largest), each holder's code and the supply from the RPC; contracts (pools, lockers, vaults) and burn addresses are left out, and the ten largest of the rest are counted | Only when GoPlus didn't answer | Blockscout PRO's free key (Etherscan serves holder lists on paid plans only) |
| A simulated buy and sale, with its taxes, standing in for GoPlus's honeypot figures | Honeypot.is | Only when GoPlus didn't answer, on Ethereum, BNB Chain and Base, and only once the owner turns it on (`HONEYPOT_IS_ENABLED`) | Keyless; see "Owner checklist" |
| Mint and freeze authority, Token-2022 extensions, the largest holders (Solana) | The Solana RPC | Every check | Your RPC plan |
| Buying it and selling it back (Solana) | Jupiter's quote | Every check | Optional key |
| A second opinion on a Solana token | RugCheck's report summary | Read only ahead of time (below); a check takes only what's kept | Public, no key |

## When GoPlus doesn't answer

The owner's decision (25 December 2026): GoPlus going down doesn't stop trading.

- **A buy RektBull decides** (the checks service's second key, the BNB Chain and Base budgets, the sniper on EVM, the
  automatic Trade desk) needs every part in `dueDiligence.MUST_RUN` to have run. GoPlus is one of them, with a stand-in
  (`STAND_INS`): when GoPlus didn't answer, RektBull's own read of the largest holders takes its place. The rest of
  what GoPlus adds, RektBull reads itself: the sale back (0x), the source and its powers (the explorer), the owner and
  the proxy slot (the RPC), and the bytecode. A coin that neither GoPlus nor the stand-in could check is refused, and
  the refusal names both. The checks service's record of the buy says the stand-in was used.
- **Where the stand-in can be read.** Blockscout serves holder lists; Etherscan's free plan doesn't. Blockscout PRO's
  free plan covers Ethereum, Arbitrum, OP Mainnet, Polygon and most other chains, and Base only on a paid plan (until
  then Base's public Blockscout explorer is asked, which may refuse a server). **Blockscout doesn't cover BNB Chain at
  all**, so there the stand-in can't be read: while GoPlus doesn't answer, automatic buys on BNB Chain are refused, as
  before. A holder source for BNB Chain (a paid BscScan plan, or another provider) would change that; it's on the
  owner's checklist below.
- **A trade the user signs** goes ahead on RektBull's own checks, and the Trade desk says so: "checked by RektBull only
  (GoPlus: why)", with what stood in.
- After five GoPlus failures in a row, GoPlus is skipped for a minute (`lib/breaker.js`), so a check doesn't wait for
  its timeout every time. Then one call is let through: a success ends the pause. A refusal by a daily limit isn't
  counted as a failure.

## On a click

A Trade desk click doesn't wait for a slow GoPlus. Once RektBull's own checks are done, GoPlus gets
`TOKEN_CHECK_GOPLUS_MARGIN_MS` more (1.5 seconds); if it hasn't answered, the click goes ahead with "checked by RektBull
only", and GoPlus's read carries on in the background. Its answer is kept as long as a scan is (6 hours), so the next
check of the coin has it at once. A scan cut short this way is kept only a minute, under its own key, which only clicks
read: a buy RektBull decides never runs on one. A click finds a full scan first when one is kept.

A GoPlus that answered with an error (not just slowly) gets its stand-ins on a click too, within the same margin and a
second more.

## RugCheck, ahead of time

RugCheck's summary is never waited for. It's read:

- for the Solana coins followed wallets bought lately, by the trade service's checks ahead of time (`checks/ahead.js`);
- in the background whenever a Solana token is checked and nothing is kept for it, so the next check has it.

A check adds what's kept (30 minutes): RugCheck's "danger" risks as medium flags and its "warn" risks as low ones, each
named "RugCheck: …" with its source. They're a second opinion beside RektBull's own Solana reads, so they can raise a
verdict to medium at most and never refuse a buy on their own. `RUGCHECK_ENABLED=false`, or the admin panel's
provider switch, turns it off.

## Limits and alerts

Every call to each source counts against its daily limit (`PROVIDER_DAILY_LIMITS`, `providers/usage.js`). The owner is
alerted (email, Telegram or push, as they set it up) once a day per provider:

- at 80% of its limit;
- when only the share kept for exits is left (`PROVIDER_EXIT_RESERVE_PCT`), and other calls are refused until the day
  turns over (UTC).

The checks and signing services only log these: they don't write to the rows every service shares.

Each explorer's calls are paced in each process (`EXPLORER_CALLS_PER_SECOND`; Etherscan's free plan allows 3 a second,
Blockscout PRO's 5, and the public explorers publish none, so 2): a call waits for its turn rather than being refused.

## Owner checklist

Checked on 31 December 2026, from each provider's own pages. Check them again before launch: free plans change.

- **Etherscan**: the free plan is 3 calls a second and 100,000 a day, for personal and research use only. Commercial use
  needs a paid plan, and the free plan doesn't cover BNB Chain, Base, OP Mainnet, Avalanche, HyperEVM or Robinhood
  Chain (those calls go to Blockscout). For launch: a paid Etherscan plan, or Blockscout alone.
- **Blockscout PRO**: the free plan is 5 calls a second and 100,000 credits a day. An Etherscan-style call costs 20
  credits, so about 5,000 calls a day. Base isn't on the free plan, and BNB Chain isn't served at all. A key is needed
  (free at dev.blockscout.com). Its Etherscan-style endpoint names the chain `chain_id` (Etherscan's is `chainid`).
- **BNB Chain holders**: no free source. Until one is chosen, automatic buys on BNB Chain wait for GoPlus.
- **GoPlus**: no free plan or limit is published for `token_security` without a key. The keyless call works today, but
  its pricing page lists it at 25 compute units a call with a key. Ask GoPlus what a commercial app's keyless use allows,
  or take a plan.
- **Honeypot.is**: no key, no published rate limit. Its API terms bar making "any portion of the API or its
  functionalities" available to third parties, and building a product competing with it. Showing its results to users
  may count, so it stays off (`HONEYPOT_IS_ENABLED=false`) until Honeypot.is gives written permission.
- **RugCheck**: the report summary is public (no key in its OpenAPI spec); it allows about 15 calls in its rate-limit
  window. No terms page could be read. Ask RugCheck to confirm that showing its summary in a commercial app is allowed.

## Tests

`test/tokenCheckSources.test.js` covers each part: the bytecode read, the stand-in and its refusal, the click's wait,
the breaker, Honeypot.is, RugCheck, the owner's alerts, the explorer's pace, and the kept source with a proxy's
implementation from the RPC. `test/checksAudit2.test.js` still holds CK2-2: a coin that neither GoPlus nor the stand-in
could check is refused.
