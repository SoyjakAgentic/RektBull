-- A tip the user chooses for the trades they sign on Solana (docs/PRIVATE_SEND.md, "Trades you sign"): lamports per
-- route, 0 for none, sent to Jito's or Helius Sender's own tip accounts (never RektBull's), and the routes it goes
-- through. A trade with a tip, how RektBull sent it ('jito', 'sender', 'jito+sender', 'public'; '+public' once the
-- grace period passed and it was sent the usual way too) and when.
ALTER TABLE trade_settings
  ADD COLUMN send_tip_lamports BIGINT NOT NULL DEFAULT 0 CHECK (send_tip_lamports = 0 OR send_tip_lamports BETWEEN 1000 AND 10000000),
  ADD COLUMN send_tip_route TEXT NOT NULL DEFAULT 'jito' CHECK (send_tip_route IN ('jito', 'sender', 'both'));
ALTER TABLE trade_proposals
  ADD COLUMN sent_via TEXT,
  ADD COLUMN sent_at TIMESTAMPTZ;
