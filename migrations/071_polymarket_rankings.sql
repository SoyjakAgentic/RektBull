-- Polymarket traders ranked by RektBull (src/polymarket/rankings.js, docs/POLYMARKET.md "Top traders"): each refresh reads
-- the candidates' positions from Polymarket's Data API and replaces the boards. Public facts about public traders, not
-- about RektBull's users; only the latest refresh is kept.
CREATE TABLE polymarket_rank_runs (
  id          BIGSERIAL PRIMARY KEY,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  candidates  INT NOT NULL DEFAULT 0,  -- traders read
  unreadable  INT NOT NULL DEFAULT 0,  -- traders whose positions couldn't be read (left out of this refresh)
  error       TEXT
);

CREATE TABLE polymarket_rank_rows (
  window_name TEXT NOT NULL CHECK (window_name IN ('24h', '7d', '30d', '90d')),
  rank        INT NOT NULL,
  leader      TEXT NOT NULL CHECK (leader ~ '^0x[0-9a-f]{40}$'),
  name        TEXT,
  stats       JSONB NOT NULL,
  run_id      BIGINT NOT NULL REFERENCES polymarket_rank_runs (id) ON DELETE CASCADE,
  PRIMARY KEY (window_name, rank)
);
