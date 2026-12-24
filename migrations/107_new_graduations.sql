-- New Graduations (src/services/newGraduations.js): each coin seen graduating from Virtuals', four.meme's or
-- pump.fun's bonding curve, RektBull's checks of it, and when the accounts that switched the agent on were told.
-- Public facts about a coin, not tied to an account; deleted 30 days after it was seen (src/privacy/retention.js).
CREATE TABLE graduation_feed (
  chain        text NOT NULL,
  token        text NOT NULL,
  launchpad    text,
  symbol       text,
  graduated_at timestamptz NOT NULL,
  seen_at      timestamptz NOT NULL DEFAULT now(),
  checked_at   timestamptz,
  passed       boolean,
  checks       jsonb,
  reason       text,
  told_at      timestamptz,
  PRIMARY KEY (chain, token)
);
CREATE INDEX graduation_feed_seen ON graduation_feed (seen_at);
