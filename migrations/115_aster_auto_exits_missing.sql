-- An automatic Aster open that filled without all its stop-loss and take-profit placed (Aster or the signing service
-- didn't answer, or refused, or the open's own answer was lost and read back later), or a copy's close whose stop-loss
-- or take-profit couldn't be cancelled: since when. The trade service places what's missing, or cancels what's left
-- (aster/auto.js, restoreExits), then clears it (AS2-1, AS2-2).
ALTER TABLE aster_auto_intents ADD COLUMN exits_missing_since TIMESTAMPTZ;
CREATE INDEX aster_auto_intents_exits_missing ON aster_auto_intents (exits_missing_since) WHERE exits_missing_since IS NOT NULL;
