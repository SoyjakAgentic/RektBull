-- The Telegram chats "Trade from Telegram" was switched on for (src/telegram/perps.js; web audit 2, WA-1): only the
-- chats linked when the wallet's fresh session switched it on can trade. A chat linked later receives alerts, and
-- trades only once the user switches it on again.
ALTER TABLE telegram_trading ADD COLUMN chats TEXT[] NOT NULL DEFAULT '{}';
