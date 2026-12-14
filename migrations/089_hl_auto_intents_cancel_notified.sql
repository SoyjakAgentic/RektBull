-- When a cancelled Hyperliquid automatic order asked for from Telegram had its result sent to that chat
-- (hyperliquid/auto.js notifyCancelled): every way an order is cancelled (the user's stop or replacement approval, a
-- grant ended, RektBull's pause, the owner's shred or reshred) is told to the chat once, by the trade service's pass.
ALTER TABLE hl_auto_intents ADD COLUMN cancel_notified_at TIMESTAMPTZ;
CREATE INDEX hl_auto_intents_cancel_to_notify ON hl_auto_intents (finished_at)
  WHERE status = 'cancelled' AND notify_chat IS NOT NULL AND cancel_notified_at IS NULL;
