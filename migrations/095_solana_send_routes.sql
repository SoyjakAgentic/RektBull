-- Solana fills and budget trades sent through Jito and Helius Sender at the same time (src/trade/privateSend.js,
-- docs/PRIVATE_SEND.md). sent_via names the routes a transaction tips; tip is what its tips add up to, in lamports.
-- Budget trades keep their signed transaction (nothing secret in it) so one that hasn't landed privately is sent the
-- usual way too, as order fills are.
ALTER TABLE solana_order_fills DROP CONSTRAINT solana_order_fills_sent_via_check;
ALTER TABLE solana_order_fills ADD CONSTRAINT solana_order_fills_sent_via_check CHECK (sent_via IN ('public', 'jito', 'sender', 'jito+sender'));

ALTER TABLE sol_budget_trades
  ADD COLUMN raw_tx    TEXT,
  ADD COLUMN tip       BIGINT,
  ADD COLUMN public_at TIMESTAMPTZ,
  ADD CONSTRAINT sol_budget_trades_sent_via_check CHECK (sent_via IN ('public', 'jito', 'sender', 'jito+sender'));
