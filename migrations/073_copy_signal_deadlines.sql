-- A copy signal carries its buy's deadline (the buy's block time plus the wallet tracker's two minutes): the signal is
-- written only before it (since PR #161), and now also taken and bought only before it, however late it's fired.
-- NULL: no deadline given (older rows); COPY_MAX_AGE_S on created_at still applies to every signal.
ALTER TABLE meme_copy_signals ADD COLUMN not_after TIMESTAMPTZ;
ALTER TABLE dex_copy_signals ADD COLUMN not_after TIMESTAMPTZ;
