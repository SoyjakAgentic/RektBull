-- A budget trade's no-op at its nonce (src/trade/privateSend.js, noOpFor), re-signed at a higher fee when it isn't
-- mined (OPEN_ITEMS 13). noop_at: when the current one was signed (or its re-pricing last tried); noop_prev: the no-ops
-- it replaced, any of which may still be the one mined, so each is read for a receipt.
ALTER TABLE meme_budget_trades ADD COLUMN noop_at TIMESTAMPTZ, ADD COLUMN noop_prev TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE dex_budget_trades ADD COLUMN noop_at TIMESTAMPTZ, ADD COLUMN noop_prev TEXT[] NOT NULL DEFAULT '{}';
