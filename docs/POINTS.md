# RektBull Points (/points)

A rebate of the trading fees a user pays RektBull, given back as points they
can spend on subscriptions. These are separate from the monthly **free points**
for safety checks (`src/payments/points.js`), which are a different allowance.

| | Default | Where it's set |
| --- | --- | --- |
| Rebate | 30% of each trading fee (owner's decision, 3 December 2026; 25% before) | Admin panel, "RektBull Points" |
| A referred user's rate (12 months) | 20% of each fee, plus 10% in cash; the referrer gets 10% (source `referral`) plus 30% in cash (docs/REFERRALS.md) | `REFERRAL_*` settings |
| A point is worth | $0.10 of subscriptions | Admin panel |
| Total supply | 1,000,000,000 points (= tokens, 1:1) | Fixed in the code (`TOTAL_SUPPLY`) |
| Most ever issued as rewards | 600,000,000 points, 60% of the total supply (owner's decision, 3 December 2026) | Fixed in the code (`CAP`) |
| Token wording on the page | "RektBull Points will be convertible 1:1 for a RektBull utility token at its token generation event (TGE)." | Admin panel |

So a $10 fee earns 30 points ($3.00 of subscriptions).

## What earns points

Every trading fee RektBull earns, credited only once the fee is known to
have been earned, and once per fee, to one account (`fee_credits`, one row per source and reference: a fee
already credited to anyone pays nothing more, Points or referral cash):

| Fee | Credited when | From |
| --- | --- | --- |
| Swap you signed (EVM, Solana) | The trade is confirmed onchain: your wallet itself ran the swap RektBull prepared (the transaction is that call, or tracing finds it in your smart wallet's batch), and it confirms no other trade of yours. A smart wallet's batch that no RPC can trace is **unverified**: no position, no exits, no Points (owner's decision, 2 December 2026) | Only the payments the trace shows inside your own fee-paying calls (0x's swap, four.meme's sale, the fee step; never an approval), along the path the fee is paid through (0x's AllowanceHolder and the Settler it calls, four.meme's TokenManager, the fee token, the fee wallet; never through a pool, a token's hook or another account, and never what called back into your wallet): a token fee's transfers to the fee wallet, a native fee's value sent to it. Untraced, only a fee step sent as a plain transfer counts. On Solana, the fee wallet's SOL rising in the transaction you paid for. Each payment counts once, whoever claims it, for any product (`trade/positions.js` `feeProof`, `trade/txProof.js`; referral audit F1 and its re-reviews) |
| Automatic swap (Trade Router) | The router's `Swapped` event is confirmed | The router's fee, as a share of the trade's value (`trade/autonomous.js`) |
| Order fill on BNB Chain or Base (stop-loss, take-profit, Meme Watch exit, limit buy) | The Meme Router's `Filled` event is confirmed | The fee in that event, priced in USD then (DefiLlama: ETH, BNB or VIRTUAL) (`trade/memeOrders.js`) |
| Order fill on Solana | The order program's own `Filled` event for that order is confirmed (only lines the program itself logged) | The fee in that event, priced in USD then (DefiLlama: SOL) (`trade/solanaOrders.js`) |
| Hyperliquid perps fee, page orders | Hyperliquid's answer reports a fill, of an order signed by the account's wallet or an agent it approved | Builder rate times what filled (`routes/hyperliquid.js`) |
| Hyperliquid perps fee, automatic | The automatic order fills | The same (`hyperliquid/auto.js`) |
| Polymarket trading fee | Polymarket's builder-trades feed shows the fill confirmed | Builder rate times the fill's USDC size, matched to the user by the hash of the order RektBull prepared (a TAKER fill of that order's wallet), or by a wallet derived from the user's own key (`polymarket/fills.js`, every 10 minutes) |
| Polymarket profit share | The redemption that paid it is confirmed | The share in the batch (`polymarket/wallets.js`) |

A rebate that can't be written (or, for an order fill, priced) is logged and never stops the trade it's for.

## The cap

The total supply is 1,000,000,000 points, the same as the token's, 1:1. Of
that, at most 600,000,000 (60%) are ever issued as rewards (rebates and
referral points); the rest is outside this code. Issuing is serialised
(a Postgres advisory lock), so the cap is never passed. The last rebate is cut
to what's left and says so. After that, rebates stop; points already earned
stay. The page and the admin panel show how many remain.

## Spending

Points buy any subscription (prepaid pass) at the point's value, rounded up:
Safety Pro for 30 days at $9 costs 90 points. The purchase and the points
spent are one database transaction, and the balance can't go below zero.

## The token wording: the owner's decision, and a caution

The owner chose to say that points will convert 1:1 to a utility token at TGE.
The wording is an admin setting, so it can change without a code change.

- **The legal question.** Promising tokens in return for fees paid is what
  regulators look at to decide whether points are a token presale (a security),
  whatever the token is called. Get legal advice before launch, especially
  where the swap desk isn't region-blocked.
- **What the cap does.** It bounds what rewards convert to at 600,000,000 tokens, 60% of the 1,000,000,000 supply.
  At 30% and $0.10 a point, it's reached after about $200M of trading fees.

## API

- `GET /v1/points` (signed in): balance, value, history, supply, the
  subscriptions and their prices in points.
- `GET /v1/points/info` (public): the rate, the cap, the wording and the prices.
- `POST /v1/points/passes/:product`: buy a subscription with points (402 if
  there aren't enough).
- Admin: `GET/PUT /v1/admin/rewards`, with a reason, logged. It sets the value,
  the rebate and the wording, never a balance.

## Tests

`test/rewardPoints.test.js` covers the rebate maths, once per fee, the cap, buying with points, a
confirmed swap, order fills on both chains (`memeOrders.test.js`, `solanaOrders.test.js`: once each, and none when the price can't be read), the Polymarket fills feed (confirmed fills only, RektBull's
code only, never twice), and the API.
