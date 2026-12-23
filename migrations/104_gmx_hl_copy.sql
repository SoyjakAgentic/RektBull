-- Copying a Hyperliquid trader onto GMX (src/gmx/hlCopy.js, docs/GMX.md "Copying Hyperliquid traders"), as Aster does:
-- a follow with venue 'gmx' (hl_copy_follows) has its copies placed in the user's own GMX account through automatic
-- GMX trading (gmx/auto.js), under the same grant and terms as copies of GMX traders.
ALTER TABLE hl_copy_follows DROP CONSTRAINT hl_copy_follows_venue_check;
ALTER TABLE hl_copy_follows ADD CONSTRAINT hl_copy_follows_venue_check CHECK (venue IN ('hyperliquid', 'aster', 'gmx'));

-- An automatic GMX order is a copy of a followed GMX trader ('copy', follow_id) or of a followed Hyperliquid trader
-- ('hl_copy', hl_follow_id, with the trader's coin and entry price on Hyperliquid, for the drift check when it's sent).
ALTER TABLE gmx_auto_intents DROP CONSTRAINT gmx_auto_intents_source_check;
ALTER TABLE gmx_auto_intents
  ADD COLUMN hl_follow_id UUID REFERENCES hl_copy_follows(id),
  ADD COLUMN hl_coin TEXT,
  ADD COLUMN leader_entry_px NUMERIC,
  ADD CONSTRAINT gmx_auto_intents_source_check CHECK (
    (source = 'copy' AND hl_follow_id IS NULL) OR (source = 'hl_copy' AND follow_id IS NULL AND hl_follow_id IS NOT NULL));
CREATE INDEX gmx_auto_intents_hl_follow ON gmx_auto_intents (hl_follow_id) WHERE hl_follow_id IS NOT NULL;

-- The copy of a Hyperliquid trader's position, with the GMX orders that opened and closed it.
ALTER TABLE hl_copy_trades
  ADD COLUMN gmx_open_intent UUID REFERENCES gmx_auto_intents(id),
  ADD COLUMN gmx_close_intent UUID REFERENCES gmx_auto_intents(id),
  -- The trader closed (or the user stopped copying with a close) while the copy's open was on its way to GMX: its close is
  -- queued as soon as the open executes.
  ADD COLUMN close_wanted_at TIMESTAMPTZ;
