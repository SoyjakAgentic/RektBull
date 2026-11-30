# Aster perps

The Aster page (`/aster`) shows Aster's perpetual markets and lets a user trade them from their **own Aster
account**. RektBull never holds the account's money or the user's keys: orders are signed by a **trading key made
and kept in the user's browser**, which the user's own wallet approves for perps trading only, never withdrawals.
RektBull earns through **Aster Code**, Aster's builder fee, taken by Aster from fills only.

This is manual trading only: the user decides every order. Automatic trading on Aster (RektBull's own key placing
orders, like Hyperliquid's "rektbull-auto") isn't built: it would need the owner's approval as an exception to the
session-key rule (CLAUDE.md), like Hyperliquid's.

Sources, read 30 November 2026: Aster's API docs (asterdex.github.io/aster-api-website: General Info, Futures
Account & Trading, Aster Code integration flow and endpoints) and Aster's own demo
(github.com/asterdex/api-docs, `demo/aster-code.py`), which the signing below follows.

## How it works

1. **Markets** come from Aster's public market data (`/fapi/v3/exchangeInfo`, `/fapi/v3/ticker/24hr`,
   `/fapi/v3/premiumIndex`): every perpetual trading now, with its lot size, tick, smallest order, mark price, funding
   and 24-hour volume (`src/aster/markets.js`).
2. **The trading key.** The page makes a key in the browser and keeps it in `localStorage` only. The user's wallet
   signs `ApproveAgent` for it: `canPerpTrade` true, `canSpotTrade` false, `canWithdraw` false, no IP list (the
   browser's address changes), 30 days (the relay refuses more than 180). "End the trading key" signs `DelAgent`.
3. **The fee.** The wallet signs `ApproveBuilder` once for RektBull's builder address at its rate
   (`ASTER_BUILDER_FEE_RATE`, 0.01% by default; Aster's cap is 0.1%). Every order through RektBull then names that
   builder and rate; Aster takes the fee when it fills, and only then. "Remove the fee approval" signs `DelBuilder`.
4. **Orders** (market, limit; stops and take-profits only to close), leverage, margin type, cancels and reading the
   account are signed in the browser by the trading key and passed on by RektBull's relay.

## Signing (`public/aster-core.js`, shared by the page and the server)

Both kinds are EIP-712 on the domain `AsterSignTransaction`, version `1`, zero verifying contract, as Aster's demo
builds them:

- **The user's wallet** signs account changes (`ApproveAgent`, `ApproveBuilder`, `DelAgent`, `DelBuilder`) on
  **chain id 56** (the page switches the wallet to BNB Chain first; nothing is sent onchain, no gas). The primary type
  is the action; its fields are the request's parameters in the order sent, first letter upper-cased
  (`agentName` → `AgentName`), typed `bool`, `uint256` (whole numbers) or `string`, then `AsterChain`, `User`,
  `Nonce`. The body is the parameters, `signature`, then `signatureChainId=56`.
- **The trading key** signs everything else: the parameters joined as `key=value&…` in the order sent, then
  `asterChain`, `user`, `signer`, `nonce`, signed as `Message { msg }` on **chain id 1666** (Aster's own; 714 on its
  test network). Sent with the signature last.
- Nonces are microseconds; Aster accepts them within 60 seconds of its clock.

## The relay (`src/aster/relay.js`)

It passes a request that is already signed on to Aster; it never signs and never receives a key. It carries:

- from the trading key: `order`, `cancel`, `leverage`, `marginType`, and the reads `balance`, `positions`,
  `openOrders`, `agents`, `builders`;
- from the user's wallet: `approveAgent` (perps only, never spot or withdrawals, no IP list, at most 180 days),
  `approveBuilder` (only RektBull's builder at exactly its rate), `delAgent` and `delBuilder` (always).

Each must be for the wallet signed in here, and a user request's signature must recover to that wallet. It refuses
everything else, whatever is signed: withdrawals, transfers (spot, sub-accounts, anyone), updating an agent's
permissions, any other endpoint, unknown parameters, a parameter twice, and characters Aster's format doesn't carry.

Order rules: a listed perpetual; `MARKET`, `LIMIT`, `STOP_MARKET` or `TAKE_PROFIT_MARKET`; stops and take-profits must
be reduce-only or close the position (they can close one, never open one); RektBull's builder at exactly its rate, or
none on an order that can only close (so a position can always be closed, even without the fee approval).

## Region blocks and the switch

The venue `aster` (`src/compliance/regions.js`) defaults to Aster's own list (its Terms & Conditions,
docs.asterdex.com/resources/terms-and-conditions): the United States, Canada, the United Kingdom, China, North Korea,
Russia, Ukraine, Cuba, Iran, Venezuela and Syria. The admin panel's Services tab has **Aster perps**. Either stops
what opens or adds risk (opening orders, leverage and margin changes, approving a trading key or the fee); closing,
cancelling, revoking and reading never stop.

## Setting it up

1. **The builder.** Pick RektBull's builder address (the Ledger account used for fees is fine). Connect it on Aster
   once so it's registered, and keep at least **100 ASTER** in its Aster futures account (Aster's requirement for a
   futures builder). Set `ASTER_BUILDER_ADDRESS` and, if not 0.01%, `ASTER_BUILDER_FEE_RATE`.
2. Set `ASTER_ENABLED=true`. `ASTER_NETWORK=testnet` points at Aster's test network.
3. **Test it live with a small account** before telling anyone: Aster's docs don't publish the typed-data layouts
   for the account changes; RektBull follows Aster's own demo, and the tests check that format, but only Aster's
   server can confirm it. Approve a key, approve the fee, place and close a $10 order, end the key.
4. Check that Aster answers from the server's address: Aster's firewall answers some automated requests with 403.

## What users should know (the page says so)

- Aster needs a **first deposit** before an account can trade (`-5050`); deposits and withdrawals are made on Aster.
- Some wallets (Rabby) refuse to sign a builder-fee approval with a non-zero rate. The user can approve the fee from
  another wallet that owns the same account, or trade on Aster directly.
- The trading key lives in this browser; another browser needs its own.

## Not yet

- RektBull Points on Aster fills (needs reading the builder's fills).
- Take-profit and stop-loss orders from the page (the relay already carries them, close-only).
- Automatic or copy trading (needs the owner's approval, above).
