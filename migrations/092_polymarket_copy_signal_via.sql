-- How each followed Polymarket trader's trade was found (polymarket/copy.js, copyStream.js): the live feed saw it and it
-- was read at once ('stream'), or the poll read it ('poll'). With the trade's block time and created_at, the copy delay.
ALTER TABLE polymarket_copy_signals ADD COLUMN via TEXT NOT NULL DEFAULT 'poll' CHECK (via IN ('stream', 'poll'));
