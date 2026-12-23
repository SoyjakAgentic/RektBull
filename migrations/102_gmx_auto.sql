-- Automatic trading on GMX (src/gmx/auto.js, docs/GMX.md "Automatic trading"): a grant is one GMX subaccount key the
-- signing service made (signer/gmx.js) that the user's wallet added on GMX's SubaccountRouter, with the terms it signed.
CREATE TABLE gmx_auto_grants (
  id               UUID PRIMARY KEY,
  account_id       BIGINT NOT NULL REFERENCES accounts(id),
  wallet           TEXT NOT NULL CHECK (wallet ~ '^0x[0-9a-f]{40}$'),     -- the user's GMX account (their EVM wallet)
  key_id           TEXT NOT NULL UNIQUE CHECK (key_id ~ '^gmx-sub-[0-9a-f]{32}$'),
  subaccount       TEXT CHECK (subaccount ~ '^0x[0-9a-f]{40}$'),           -- the key's address, once the signing service made it
  valid_until      TIMESTAMPTZ NOT NULL,                                   -- the terms' end, and GMX's expiry for the key
  max_trade_usd    NUMERIC NOT NULL CHECK (max_trade_usd > 0),
  max_day_usd      NUMERIC NOT NULL CHECK (max_day_usd > 0),
  max_leverage     INTEGER NOT NULL CHECK (max_leverage BETWEEN 1 AND 50),
  markets          TEXT[],                                                 -- NULL: any market deep enough
  thin_markets     BOOLEAN NOT NULL DEFAULT false,
  country          TEXT,                                                   -- where the user was last seen (region blocks)
  seen_at          TIMESTAMPTZ,
  max_count        INTEGER NOT NULL CHECK (max_count > 0),                 -- GMX's most order actions for the key
  float_wei        NUMERIC NOT NULL CHECK (float_wei >= 0),                -- ETH the approval sends the key for gas and fees
  top_up_wei       NUMERIC NOT NULL CHECK (top_up_wei >= 0),               -- GMX's top-up from the user's WETH, each action
  terms            JSONB,                                                  -- as the user's wallet signed them
  terms_issued_at  BIGINT,
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'ended')),
  end_reason       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  activated_at     TIMESTAMPTZ,
  ended_at         TIMESTAMPTZ,
  swept_at         TIMESTAMPTZ,                                            -- the key's leftover ETH sent back to the wallet
  sweep_tx         TEXT,
  sweep_raw        TEXT,                                                   -- as signed, kept before it's sent, sent again only as is
  sweep_nonce      BIGINT,
  sweep_sent_at    TIMESTAMPTZ,
  sweep_error      TEXT,                                                   -- refused onchain: the key is kept for the owner
  retire_tried_at  TIMESTAMPTZ,                                            -- last pass that tried to retire the key (the least recent first)
  shredded_at      TIMESTAMPTZ
);
CREATE UNIQUE INDEX gmx_auto_grants_one_live ON gmx_auto_grants (account_id) WHERE status IN ('pending', 'active');
CREATE INDEX gmx_auto_grants_ended ON gmx_auto_grants (retire_tried_at NULLS FIRST, ended_at) WHERE status = 'ended' AND shredded_at IS NULL;

-- One automatic order: an open, a close, a copy's stop-loss, or the cancel of that stop-loss once the copy closed.
-- Signed by the signing service, sent by the trade service; GMX's keepers execute it (all of it) or cancel it, read back from GMX's events.
CREATE TABLE gmx_auto_intents (
  id               UUID PRIMARY KEY,
  account_id       BIGINT NOT NULL REFERENCES accounts(id),
  grant_id         UUID NOT NULL REFERENCES gmx_auto_grants(id),
  market           TEXT NOT NULL CHECK (market ~ '^0x[0-9a-f]{40}$'),
  is_long          BOOLEAN NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('open', 'close', 'stop', 'cancel')),
  size_usd         NUMERIC NOT NULL CHECK (size_usd > 0),                  -- asked for; a close's is sized again when sent
  collateral_usdc  NUMERIC,                                                -- an open's
  leverage         NUMERIC,
  stop_loss_pct    NUMERIC,
  source           TEXT NOT NULL CHECK (source IN ('copy')),
  follow_id        UUID REFERENCES gmx_copy_follows(id),
  signal_id        BIGINT,
  close_of         UUID REFERENCES gmx_auto_intents(id),                   -- a close's or stop's copy
  status           TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'done', 'cancelled', 'failed')),
  nonce            BIGINT,
  tx_hash          TEXT,
  raw              TEXT,                                                   -- the signed transaction, sent again only as is
  order_key        TEXT,
  mined_block      BIGINT,                                                 -- the block its transaction was mined in
  read_at          TIMESTAMPTZ,                                            -- when the trade service last read it back
  filled_usd       NUMERIC,                                                -- what GMX executed (all of it, or none)
  exec_block       BIGINT,                                                 -- the Arbitrum block GMX executed (or placed) it in
  charged          JSONB,                                                  -- a copy's close: the reductions it counted as the copy's ([{key, usd}]), so no other copy counts them too
  error            TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  tried_at         TIMESTAMPTZ,
  sent_at          TIMESTAMPTZ,
  finished_at      TIMESTAMPTZ
);
CREATE INDEX gmx_auto_intents_queue ON gmx_auto_intents (status, created_at) WHERE status IN ('queued', 'sending', 'sent');
CREATE INDEX gmx_auto_intents_account ON gmx_auto_intents (account_id, created_at);
-- One open per follow and trader signal; one close per copy and signal; one stop-loss, and one cancel of it, per copy.
CREATE UNIQUE INDEX gmx_auto_intents_open ON gmx_auto_intents (follow_id, signal_id) WHERE kind = 'open';
CREATE UNIQUE INDEX gmx_auto_intents_close ON gmx_auto_intents (close_of, signal_id) WHERE kind = 'close';
CREATE UNIQUE INDEX gmx_auto_intents_stop ON gmx_auto_intents (close_of) WHERE kind = 'stop';
CREATE UNIQUE INDEX gmx_auto_intents_cancel ON gmx_auto_intents (close_of) WHERE kind = 'cancel';

-- A follow copies automatically (with the account's active grant) instead of only alerting.
ALTER TABLE gmx_copy_follows ADD COLUMN automatic BOOLEAN NOT NULL DEFAULT false;
