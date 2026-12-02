# Referrals (built 1 December 2026)

The owner's terms (1 December 2026), after comparing competitors' programs (Trojan 27.5–47.5% over 5 levels,
Blazing 35% + 4 levels, Photon ~30%, OKX DEX 10–50% by volume, Hyperliquid 10% + 4% off, Polymarket 10% + 5% for 30
days, Banana Gun 10% + boosts; referred users commonly get 10% off):

| For 12 months after each sign-up, of every fee RektBull earns from a referred user | Cash | RektBull Points |
|---|---|---|
| The referrer | **30%** (`REFERRAL_REFERRER_CASH_BPS`) | **10%** (`REFERRAL_REFERRER_POINTS_BPS`) |
| The referred user | **10%** (`REFERRAL_REFEREE_CASH_BPS`) | **20%** (`REFERRAL_REFEREE_POINTS_BPS`), instead of the usual 25% rebate |

In the most expensive case RektBull keeps 60% of the fee in cash. Points cost RektBull only what they're spent on
(subscriptions, AI credits). One level only: no rewards for a referral's referrals.

- **The fee** is the one RektBull earns, exactly the fee the Points rebate is counted on (`rewards/points.js`
  `credit`): the 1% swap fee, the perps builder fees, Polymarket's builder fee and profit share, the cross-chain fee,
  CoW Swap's partner fee after CoW DAO's share, and so on. A payout is never more than what came in.
- **Partners:** the admin panel can set a referrer's cash share to a partner rate, at most
  `REFERRAL_PARTNER_MAX_BPS` (40%).
- **Duration:** `REFERRAL_MONTHS` (12) from the sign-up, for both sides; after it, the referred user is an ordinary
  trader (the usual 25% Points rebate, no cash).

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

Inside the Points rebate's transaction, once per fee (the same fee recorded twice pays once): cash rows for both
sides in `referral_cash` (dollars), the referred user's Points at 20%, and the referrer's Points at 10% (source
`referral`). Cash becomes withdrawable after `REFERRAL_CASH_HOLD_HOURS` (24).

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
| A stolen session | A withdrawal goes only to the account's own linked wallet (there's no address field), and **that wallet must sign the request**. Linking or unlinking a wallet needs a **signature from one of the account's wallets in the last 15 minutes** (a session alone can't), and the owner gets an alert on every channel when a wallet is linked. A wallet linked in the last `REFERRAL_NEW_WALLET_HOURS` (48) can't receive one. A smart wallet's signature is checked on the payout chain itself, so it's a wallet that exists there. The admin panel's changes need a fresh signature too: the session's signing time (`sat`), which nothing but a signature sets. |
| Fees that were never paid | Cash comes only from fees RektBull earned, and a fee counts only when the chain shows it paid: a Trade desk trade confirms only with the transaction RektBull prepared (one transaction, one trade), and its fee counts only as far as a transfer to the fee wallet shows it (docs/POINTS.md); a LI.FI cross-chain swap only when LI.FI's record names this swap's wallet, recipient, token, amount and RektBull's integrator. |
| A bug or a forged balance | The 24-hour hold. A daily limit per account ($500 by default): over it, a withdrawal **waits for the owner's review; it is never refused**. Partners (a partner rate is set) have **no daily limit** unless the owner sets one for them, and the owner can set any account's own limit, or none (owner's decision, 2 December 2026: limits mustn't put off KOLs). An all-accounts limit a day ($10,000 by default): payouts over it wait in the queue, and the owners get an alert (once a day) to raise it or pause payouts. Over the review size ($500), or from an account whose referral earnings passed $1,000 in a day, a withdrawal waits for review (not for partners). Every limit is an admin setting (`PUT /v1/admin/referrals/limits`; per account `PUT /v1/admin/referrals/:account/limit`), the environment's `REFERRAL_*_USD` only the defaults. The trade service checks again, before sending, that the account's withdrawals are within what it earned; one that isn't is held for review. |
| Paying twice | A withdrawal is signed and recorded (`raw_tx`) before it's broadcast, and only that same transaction is ever broadcast again. One that didn't happen onchain is marked failed and its amount is available again, only on proof: a reverted EVM transfer; an EVM transfer whose nonce another transaction used (each payout's nonce is kept, so a dropped broadcast never hands its nonce to the next); a SOL transfer whose error is finalized, or that is still unseen (status and full transaction) on three checks over two minutes, 150 blocks past its blockhash's last valid height at finalized. One lagging RPC node can't make a paid transfer look unpaid. |
| One stuck withdrawal | One that can't go out yet (an empty float, a price that couldn't be read, the day's limit) is tried again in a few minutes, so the ones behind it, in other assets, still go. |
| The admin panel | It can't send, name a destination or see a key. It can pause payouts (the **Referral payouts** switch: withdrawals wait, queued), freeze an account (its queued withdrawals move to review, and the payout job checks the freeze again before signing; a frozen account's withdrawal can only be refused, or released once it's unfrozen), set a partner rate, and release or refuse a held withdrawal (released, it goes to the wallet that signed for it). |

The trade service sends payouts on its tick (`rewards/payouts.js` `tick`), oldest first, one sender at a time.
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
