-- Graduation Watch (src/services/graduationWatch.js): what each watched coin's bonding curve was last read
-- as, once for everyone. Public onchain facts, not tied to an account.
CREATE TABLE graduation_coins (
  chain        TEXT NOT NULL,
  token        TEXT NOT NULL,
  launchpad    TEXT,                       -- virtuals, fourmeme, pumpfun; null when not a curve coin
  symbol       TEXT,
  state        TEXT NOT NULL CHECK (state IN ('curve', 'graduated', 'closed', 'not_curve')),
  progress_pct NUMERIC,                    -- how much of what the curve sells is sold
  agent_token  TEXT,                       -- Virtuals: the token it trades as once graduated
  source       TEXT,
  graduated_at TIMESTAMPTZ,                -- when RektBull saw it graduate (null if first read already graduated)
  checked_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (chain, token)
);
CREATE INDEX graduation_coins_checked ON graduation_coins (checked_at);
