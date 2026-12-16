-- A privately sent trade sent the usual way (src/trade/privateSend.js): public_at, once set, is never cleared, so it
-- always means "it may have been sent the usual way" (a sender that finds every relay refused it, past a copy's
-- deadline, fails it only while public_at is null and no no-op is out at its nonce). public_retry: the last attempt the
-- usual way couldn't reach the chain's RPC, or was cut short before its outcome was recorded (it's set when the attempt
-- is claimed and cleared once the outcome is known), so the confirmation pass tries it again, only while the trade is
-- under 30 minutes old (and RektBull's emergency stop is off, for a buy or an order fill). not_after: a copy buy's own
-- deadline, which a retry keeps to too. noop_tx, noop_raw: a budget buy that mustn't be sent again (the stop, its
-- deadline) gets a no-op at its nonce instead (privateSend.noOpFor), so the executor's later trades aren't held behind
-- it; once that lands, the buy can't. noop_due: one was decided but couldn't be signed yet (KMS or the signature log
-- didn't answer), so each pass tries again.
ALTER TABLE meme_order_fills ADD COLUMN public_retry BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE meme_budget_trades ADD COLUMN public_retry BOOLEAN NOT NULL DEFAULT false, ADD COLUMN not_after TIMESTAMPTZ,
  ADD COLUMN noop_tx TEXT, ADD COLUMN noop_raw TEXT, ADD COLUMN noop_due BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE dex_budget_trades ADD COLUMN public_retry BOOLEAN NOT NULL DEFAULT false, ADD COLUMN not_after TIMESTAMPTZ,
  ADD COLUMN noop_tx TEXT, ADD COLUMN noop_raw TEXT, ADD COLUMN noop_due BOOLEAN NOT NULL DEFAULT false;
