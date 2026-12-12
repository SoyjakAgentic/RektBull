-- An automatic open that filled without all its stop-loss and take-profit placed (the signing service or Hyperliquid
-- didn't answer, or refused): since when. The trade service places what's missing (hyperliquid/auto.js, restoreExits),
-- then clears it.
ALTER TABLE hl_auto_intents ADD COLUMN exits_missing_since TIMESTAMPTZ;
CREATE INDEX hl_auto_intents_exits_missing ON hl_auto_intents (exits_missing_since) WHERE exits_missing_since IS NOT NULL;
