-- When a cancelled Hyperliquid automatic order asked for from Telegram had its result sent to that chat
-- (hyperliquid/auto.js notifyCancelled): every way an order is cancelled (the user's stop or replacement approval, a
-- grant ended, RektBull's pause, the owner's shred or reshred) is told to the chat once, by the trade service's own job.
-- cancel_notify_failed_at: when Telegram last refused it; those are tried after every one not yet tried.
ALTER TABLE hl_auto_intents ADD COLUMN cancel_notified_at TIMESTAMPTZ, ADD COLUMN cancel_notify_failed_at TIMESTAMPTZ;
CREATE INDEX hl_auto_intents_cancel_to_notify ON hl_auto_intents (cancel_notify_failed_at NULLS FIRST, finished_at)
  WHERE status = 'cancelled' AND notify_chat IS NOT NULL AND cancel_notified_at IS NULL;
