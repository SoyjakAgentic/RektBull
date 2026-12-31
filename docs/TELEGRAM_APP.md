# The Telegram Mini App

The owner's direction of 26 November 2026: a Telegram trading terminal where
RektBull never holds a key. This page covers the Mini App. The bot's commands
are in [HYPERLIQUID.md](HYPERLIQUID.md) ("From Telegram"), and the phone
layout and wallet links are in [MOBILE.md](MOBILE.md).

## What it is

RektBull's own page inside Telegram (`/tg`: `public/tg.html`, `public/tg.js`).
The bot opens it: `/app` sends an "Open RektBull" button, and the owner can
also set it as the bot's menu button (below).

| It shows | It does |
|---|---|
| Automatic trading on Hyperliquid: on or off, the limits and what's used | Opens a position, after Telegram's own confirmation dialog. Needs automatic trading on and "Trade from Telegram" switched on on the Perps page |
| The Hyperliquid positions, with Hyperliquid's info API as the source | Closes a position (a way out: never held back by a region, a pause or the switch) |
| The latest 20 alerts | Opens a followed wallet's buy (a copy) in the user's own wallet app ("Open in your wallet"); every buy is signed there |

Orders go through automatic trading (`hyperliquid/auto.js`):
- **Limits and checks:** the same as any automatic order. The page says they
  are enforced by RektBull, not onchain, and what the most a user can lose is.
- **Fee:** the user decided the trade, so it carries their own 0.025%.
- **Result:** it comes back to the Telegram chat.

## Who it is (telegram/webapp.js)

- **Launch data.** Telegram hands the page signed launch data (`initData`).
  RektBull checks it as Telegram's docs say (core.telegram.org/bots/webapps,
  "Validating data received via the Mini App"):
  - the secret is HMAC-SHA-256 of the bot's token, keyed with `WebAppData`;
  - the hash is HMAC-SHA-256 of the sorted `key=value` lines, keyed with that
    secret;
  - data older than an hour is refused.
- **The account.** It's the one this Telegram user linked for alerts (a
  private chat's id is the user's id). With no linked account, or more than
  one, the page says how to fix it and gives no token.
- **Trading.** Opening a position from the Mini App needs "Trade from
  Telegram" switched on for this chat (docs/HYPERLIQUID.md, "From Telegram"):
  a chat linked after it was switched on sees alerts and positions, and
  trades only once the user switches it on again. Closing is never held back.
- **The Telegram token** (scope `telegram`, 12 hours):
  - It works on `/v1/tg/*` only. It can't sign in to the site, change settings,
    link wallets, switch on its own trading, or delete data.
- **Linking the chat** ("Connect Telegram") and switching on "Trade from
  Telegram" need a signature from one of the account's wallets in the last 15
  minutes, as linking a wallet does: a session alone can't give a chat a hold on
  the account. Once a chat is linked, every channel of the account is told.
  - Every call checks the chat is still linked, so unlinking or `/stop` ends
    it at once.
  - The chat is recorded as linked by the wallet the session signed in with,
    and "Trade from Telegram" as switched on by it. Unlinking that wallet (a
    leaked key, say) names them, then turns them off with the sessions it signed
    in; what the other wallet set up stays. The Alerts page shows why, and the
    chat is linked again from the remaining wallet's session.
  - A link code made from that wallet's session, used after the unlink, links
    nothing, and a switch-on still under way when it lands is refused: each is
    checked against the account's wallets under the lock the unlink takes.

## Regions

The Mini App's requests come from the user's own device, so the region lists
apply as on the site (compliance/regions.js):
- **Opening the app:** the Telegram list applies (no blocks by default).
- **Every open:** both Hyperliquid lists apply (manual and automatic).
- **Each visit:** it records where the user is, for automatic orders.

## Its page

- **Telegram's script.** It loads Telegram's own script, as Telegram's docs
  require: `https://telegram.org/js/telegram-web-app.js?65`, the version the
  docs gave on 28 November 2026.
- **Its own headers:**
  - its scripts come from itself and telegram.org;
  - it may be framed by Telegram's web clients (`web.telegram.org`,
    `webk.telegram.org`, `webz.telegram.org`);
  - every other page still refuses to be framed.
- **It's not in the menu or the sitemap.** It's `noindex`.

## Setting it up (the owner, once)

1. BotFather, `/setmenubutton`: choose the bot, then give the URL
   `https://<your domain>/tg` and the title "RektBull". Or skip this and
   users send `/app`.
2. Optionally, BotFather `/newapp`, for a direct `t.me/<bot>/<app>` link.

## Not yet

- **WalletConnect:** signing in the wallet app without leaving Telegram. It
  comes when the owner decides on its licence (docs/MOBILE.md). Until then, a
  copy opens in the wallet app's own browser.
- **Polymarket and meme orders from the Mini App:** each needs the user's own
  wallet to sign, so it waits for WalletConnect too.

## Tests

- `test/telegramApp.test.js`:
  - launch data: valid, tampered, signed by another bot, too old, no user;
  - sessions: not linked, then linked;
  - the token works on the Mini App's routes and nowhere else, and a site
    session isn't accepted there;
  - home: the positions with their source, and alerts with a copy's link;
  - opening: refused while "Trade from Telegram" is off, then queued with the
    user's limits and the chat for its result;
  - regions: a visit records the place, a blocked country is refused (451),
    closing still works, and the Telegram list blocks the app itself;
  - unlinking ends the token;
- `test/telegramUnlink.test.js`: unlinking a wallet, either kind, names and then
  turns off the chats its sessions linked and the switch they turned on, and
  leaves the other wallet's chat;
  - the page's headers.
- `test/browser/telegramApp.js` (Chromium as an iPhone, Telegram's script
  stood in for):
  - signed in by launch data, then the positions;
  - an open confirmed in Telegram's dialog;
  - a copy opening in a wallet app through Telegram;
  - no sideways scroll.
