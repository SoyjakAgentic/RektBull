# Referrals (built 1 December 2026)

The owner's terms (1 December 2026), after comparing competitors' programs (Trojan 27.5–47.5% over 5 levels,
Blazing 35% + 4 levels, Photon ~30%, OKX DEX 10–50% by volume, Hyperliquid 10% + 4% off, Polymarket 10% + 5% for 30
days, Banana Gun 10% + boosts; referred users commonly get 10% off):

| For 12 months after each sign-up, of every fee RektBull earns from a referred user | Cash | RektBull Points |
|---|---|---|
| The referrer | **30%** (`REFERRAL_REFERRER_CASH_BPS`) | **10%** (`REFERRAL_REFERRER_POINTS_BPS`) |
| The referred user | **10%** (`REFERRAL_REFEREE_CASH_BPS`) | **20%** (`REFERRAL_REFEREE_POINTS_BPS`), instead of the usual 30% Points rebate (a third of it as cash instead) |

In the most expensive case RektBull keeps 60% of the fee in cash. Points cost RektBull nothing until the token
launch (nothing is sold for them). One level only: no rewards for a referral's referrals.

- **The fee** is the one RektBull earns, exactly the fee the Points rebate is counted on (`rewards/points.js`
  `credit`): the 1% swap fee, the perps builder fees, Polymarket's builder fee and profit share, the cross-chain fee,
  CoW Swap's partner fee after CoW DAO's share, and so on. A payout is never more than what came in.
- **Partners:** the admin panel can set a referrer's cash share to a partner rate, at most
  `REFERRAL_PARTNER_MAX_BPS` (40%).
- **Duration:** `REFERRAL_MONTHS` (12) from the sign-up, for both sides; after it, the referred user is an ordinary
  trader (the usual 30% Points rebate, no cash).

Code: `src/rewards/referrals.js` (codes, attaching, the split, balances, withdrawals, admin), `src/rewards/payouts.js`
(the payout wallets), `rewards/points.js` (calls the split inside its own transaction), `public/referrals.js` (the
Points page's **Refer friends** card), `public/common.js` (keeps a `?ref=` link and adds it at sign-in), the admin
panel's **Referrals** card, migration `058_referrals.sql`. Tests: `test/referrals.test.js`, `test/browser/referrals.js`.

## Codes and signing up

- Every account has a code (8 random letters and digits); a user may choose their own once (3–24 of `a-z 0-9 _ -`;
  "rektbull" and a few others are reserved).
- A link is `https://rektbull.com/?ref=CODE` (any page). The browser keeps the code for 30 days and adds it to the
  account at its first sign-in.
- A code is attached once and never changed: within `REFERRAL_ATTACH_DAYS` (7) of the account's creation, before its
  first fee, never the account's own code.

## Earning

Inside the Points rebate's transaction, once per fee, to one account (`fee_credits`: the same fee offered again, to
anyone, pays nothing more): cash rows for both sides in `referral_cash` (dollars), the referred user's Points at 20%,
and the referrer's Points at 10% (source `referral`). The shares are taken in turn from what's left of the fee, the
referrer's cash last, so whatever the settings they never come to more than the fee; a partner rate past what's left
is refused. Cash becomes withdrawable after `REFERRAL_CASH_HOLD_HOURS` (24).

A **frozen** account (admin panel) earns nothing new from referrals and can't withdraw until it's unfrozen. A frozen
referrer doesn't stop the referred user's own cash back.

## Withdrawals

**Approved by the owner on 1 December 2026**: an exception to "RektBull's keys are used only for trading". RektBull's
**payout wallets** are KMS keys used only by the trade service: `KMS_PAYOUT_KEY_VERSION` (secp256k1, one address on
the EVM chains, `PAYOUT_WALLET_EVM`) and `KMS_SOLANA_PAYOUT_KEY_VERSION` (Ed25519, `PAYOUT_WALLET_SOLANA`). They hold
only a **float the owner tops up** from the fee wallet, about a week of expected withdrawals. **The most that can
ever be lost is that float**; everything else stays in the fee wallet.

Assets: **SOL on Solana**, **USDT on BNB Chain**, **USDC on Base**, **USDT on Ethereum** (minimum $25 there,
`REFERRAL_WITHDRAW_MIN_USD_ETHEREUM`, since RektBull pays the gas; $5 elsewhere). The stablecoins are paid 1:1 in
dollars; SOL at its price when it's sent.

The controls, each separate:

| Risk | Control |
|---|---|
| The key is copied | It can't be: a KMS key never leaves Google's hardware. Only the trade service's account can use it, every use is in KMS's audit log, and every signature is written to `key_signatures` first so each can be matched to a payout. It can be disabled in Google Cloud in seconds. |
| A stolen session | A withdrawal goes only to the account's own linked wallet (there's no address field), and **that wallet must sign the request**. Linking or unlinking a wallet needs a **signature from one of the account's wallets in the last 15 minutes** (a session alone can't), and the owner gets an alert on every channel when a wallet is linked, at critical so no channel's minimum severity holds it back. A session counts only while the wallet that signed it in is still one of the account's, so unlinking a wallet whose key leaked signs out every session it made. Removing an alert channel tells that channel, and linking Telegram (which can trade from Telegram) needs the same fresh signature and tells the account's other channels, so a session can't quietly cut the owner off before it links. A wallet linked in the last `REFERRAL_NEW_WALLET_HOURS` (48) can't receive one. A smart wallet's signature is checked on the payout chain itself, so it's a wallet that exists there, and a smart wallet signs in only on the chain its account first proved it on (the same address can be someone else's contract elsewhere), never on a testnet in production. Linking or unlinking keeps the session as it was (no fresher, no longer). Admin rights need the session to have been signed in by a wallet in `ADMIN_WALLETS` (its `sw`), never one merely linked to the admin's account, and every admin change needs that signature from the last 15 minutes (`sat`, set only by a sign-in): a test walks every `/v1/admin` route to check. |
| Fees that were never paid | Cash comes only from fees RektBull earned, and a fee counts only when the chain shows it paid inside the user's own call: a Trade desk trade's fee only as far as the wallet's own prepared call paid the fee wallet (the transaction is that call, or tracing finds it in a smart wallet's batch; docs/POINTS.md); a LI.FI cross-chain swap's only when LI.FI's record names this swap's wallet, recipient, token, amount and RektBull's integrator **and** the transaction is the quoted call, sent by that wallet; a Relay swap's per Relay request. Each transaction a fee is counted from counts once, for any product (`fee_txs`). |
| A bug or a forged balance | The 24-hour hold. A daily limit per account ($500 by default): over it, a withdrawal **waits for the owner's review; it is never refused**. Partners (a partner rate above 0% is set) have **no daily limit** unless the owner sets one for them, and the owner can set any account's own limit, or none (owner's decision, 2 December 2026: limits mustn't put off KOLs). An all-accounts limit a day ($10,000 by default), read from the database before each payout (never a copy of the settings): payouts over it wait in the queue, and the owners get an alert (once a day) to raise it or pause payouts. Over the review size ($500), or from an account whose referral earnings passed $1,000 in a day, a withdrawal waits for review (not for partners). Every limit is an admin setting (`PUT /v1/admin/referrals/limits`; per account `PUT /v1/admin/referrals/:account/limit`), the environment's `REFERRAL_*_USD` only the defaults. The trade service checks again, before sending, that the account's withdrawals are within what it earned; one that isn't is held for review. |
| Paying twice | A withdrawal is signed and recorded (`raw_tx`) before it's broadcast, and only that same transaction is ever broadcast again. It is marked paid or failed only on what one of RektBull's own RPC endpoints shows (never the public fallback); when none is set, or its read fails, the payout is only broadcast again (a speed-up waits for a read that works) and marked stuck after 30 minutes like any other. It is failed, its amount available again, only on proof the chain gives: an EVM receipt with status 0, 12 blocks deep, or a SOL transfer's finalized error. **A payout that can't be found is never failed by itself** (a lagging or pruned RPC node could make a paid transfer look unpaid): after 30 minutes it's marked stuck, the owners are alerted, and new payouts on its chain wait. On an EVM chain the owner can **Speed up** it (owner's decision, 2 December 2026): the trade service re-signs the same transfer at the same nonce with a higher fee, so only one of them can be mined, and every hash signed for it is checked. **Never landed** (its amount available again) is accepted only once the chain shows it can't land, read on one of RektBull's own RPC endpoints: on EVM, the wallet's nonce count (12 blocks deep) is past the payout's, no hash signed for it has a receipt, and the owner names the transaction that used the nonce (from an explorer), which must be the payout wallet's, at that nonce, mined, and not one of the payout's own; on Solana, its blockhash has expired, and our node's ledger reaches back to the slot its blockhash was read at (recorded when it was signed) and doesn't hold it. "Not found" on an explorer isn't enough. Each EVM payout's nonce is kept, and the next is past every payout this wallet has signed. A speed-up is at least 10% over the fee before (a legacy transaction, as on BNB Chain, is re-signed as legacy); one that can't be signed (gas, the fee ceiling, a changed key) signs nothing, and every transaction signed for the payout keeps being broadcast. No two payouts on their way can share a nonce (a unique index). A SOL payout's blockhash is read only from our own endpoint, and its message must be exactly one plain transfer (150 bytes) before it's signed. |
| One stuck withdrawal | One that can't go out yet (an empty float, a price that couldn't be read, the day's limit) is tried again in a few minutes, so the ones behind it, in other assets, still go. Payouts already on their way count against the float and the gas: one that would revert, or couldn't pay its gas, waits unsigned. No payout pays more per unit of gas than its chain's ceiling (60 gwei on Ethereum, 10 on BNB Chain, 2 on Base; `PAYOUT_MAX_FEE_GWEI_<CHAIN>`), whatever a node reports: it waits instead, and Speed up stops at the ceiling. Every payout still on its way counts against the all-accounts daily limit, however old, and keeps the time it was first signed. |
| A lost or blocked wallet | A payout goes only to the account's wallet as it is now: a withdrawal signed for a wallet since unlinked, or from an account either of whose wallets the owner blocked, is held for review. The user can cancel their own queued or held withdrawal (its amount is available again). |
| A wrong price | A SOL payout's dollar amount is converted at SOL's price from two independent sources, DefiLlama and Coinbase's exchange ticker, which must agree within 2% (averaged); otherwise, or if either can't be read, it waits. |
| The admin panel | It can't send, name a destination or see a key. It can pause payouts (the **Referral payouts** switch: withdrawals wait, queued; read again just before each payout is signed, so a pause stops a pass already running), freeze an account (its queued withdrawals move to review, and the payout job checks the freeze again before signing; a frozen account's withdrawal can only be refused, or released once it's unfrozen), set a partner rate, release or refuse a held withdrawal (released, it goes to the wallet that signed for it, if that is still the account's), speed up a stuck EVM payout, and mark a stuck payout never landed (refused unless the chain shows it can't land). A payout already signed isn't recalled by a freeze: its transaction is the payout, broadcast until it settles. |

The trade service sends payouts in a job of their own (`referral_payouts`, `rewards/payouts.js` `tick`), so a failing
trade tick never holds them up: oldest first, one sender at a time. Withdrawals are in whole cents (rounded down), so
what the wallet signs is exactly what's paid.
A payout the float can't cover waits ("waiting for the payout wallet to be topped up"); the admin panel shows each
payout wallet's balance and gas.

## Setting it up (owner)

1. In Google Cloud KMS (HSM), create two keys next to the trade service's others: `referral-payouts`
   (EC_SIGN_SECP256K1_SHA256) and `referral-payouts-solana` (EC_SIGN_ED25519). Grant `roles/cloudkms.signer` on them
   to the trade service's account only.
2. Set `KMS_PAYOUT_KEY_VERSION`, `PAYOUT_WALLET_EVM` (the key's address), `KMS_SOLANA_PAYOUT_KEY_VERSION` and
   `PAYOUT_WALLET_SOLANA` (its address). Payouts refuse to sign if the key's address isn't the one named.
3. From the fee wallet, send the float: USDT and some BNB for gas on BNB Chain, USDC and some ETH on Base, USDT and
   ETH on Ethereum, and SOL on Solana. Top it up weekly. Until an asset's wallet is set up, the page shows it as
   "opening soon" and refuses withdrawals in it.
