-- Market risks a user opts into, after the page shows each one's risk notice (docs/ASTER.md, docs/POLYMARKET.md), as
-- on Hyperliquid (hl_auto_grants.opt_ins). Protections are never waived.

-- Aster automatic and copy trading: 'thin' opens in markets with 24-hour volume under ASTER_AUTO_MIN_DAY_VOLUME_USD.
ALTER TABLE aster_auto_grants ADD COLUMN opt_ins TEXT[] NOT NULL DEFAULT '{}' CHECK (opt_ins <@ ARRAY['thin']::TEXT[]);

-- Automatic Polymarket copies of this trader also where the book is thin (a spread over POLYMARKET_COPY_MAX_SPREAD_CENTS,
-- or liquidity under POLYMARKET_COPY_MIN_LIQUIDITY_USD). A book with no bid or no ask is never traded.
-- thin_books_by: the wallet, signed in, that accepted the notice; the waiver holds only while the Session Key copying
-- trades with was authorised by that same wallet.
ALTER TABLE polymarket_copy_follows ADD COLUMN thin_books BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN thin_books_by TEXT,
  ADD CONSTRAINT polymarket_copy_follows_thin_books_by CHECK (NOT thin_books OR thin_books_by IS NOT NULL);
