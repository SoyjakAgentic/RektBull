-- Which wallet's session linked a Telegram chat, and which switched on "Trade from Telegram" (src/alerts/channels.js,
-- src/telegram/perps.js): unlinking that wallet turns them off (sign-in audit follow-up), as it ends the sessions it
-- signed in. NULL for the other channel kinds.
ALTER TABLE alert_link_codes ADD COLUMN signer TEXT;
ALTER TABLE alert_channels ADD COLUMN linked_by TEXT;
ALTER TABLE telegram_trading ADD COLUMN switched_on_by TEXT;
