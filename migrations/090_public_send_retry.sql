-- A privately sent trade sent the usual way (src/trade/privateSend.js): public_at, once set, is never cleared, so it
-- always means "it may have been sent the usual way" (a sender that finds every relay refused it, past a copy's
-- deadline, fails it only while public_at is null). public_retry: the last attempt the usual way couldn't reach the
-- chain's RPC, so the confirmation pass tries it again, only while the trade is under 30 minutes old.
ALTER TABLE meme_order_fills ADD COLUMN public_retry BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE meme_budget_trades ADD COLUMN public_retry BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE dex_budget_trades ADD COLUMN public_retry BOOLEAN NOT NULL DEFAULT false;
