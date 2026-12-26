-- Aster automatic trading (src/signer/aster.js, docs/ASTER.md "Automatic and copy trading"): the signing service's
-- records for each grant's own Aster key, kept like Hyperliquid's and GMX's.

-- Keys for Aster are made and sealed the same way (signer/keystore.js), under the venue 'aster'.
ALTER TABLE signer.agent_keys DROP CONSTRAINT agent_keys_venue_check;
ALTER TABLE signer.agent_keys ADD CONSTRAINT agent_keys_venue_check CHECK (venue IN ('hyperliquid', 'gmx', 'aster'));

-- The latest terms each user signed for each Aster key (public/aster-core.js). Only a later signing replaces them.
CREATE TABLE signer.aster_terms (
  agent        TEXT PRIMARY KEY,
  account      TEXT NOT NULL,
  terms        JSONB NOT NULL,
  chain_id     BIGINT NOT NULL,
  signature    TEXT NOT NULL,
  issued_at    BIGINT NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every automatic open signed: what counts against the user's 24 hours, at its full notional until Aster's answer (or a
-- later read of the order, by this service) says what filled.
CREATE TABLE signer.aster_opens (
  client_id     TEXT PRIMARY KEY,           -- the order's newClientOrderId
  account       TEXT NOT NULL,
  agent         TEXT NOT NULL,
  symbol        TEXT NOT NULL,
  notional_usd  NUMERIC NOT NULL,
  filled_usd    NUMERIC,
  signed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at    TIMESTAMPTZ
);
CREATE INDEX aster_opens_account_signed ON signer.aster_opens (account, signed_at);

-- The orders this service placed for each account: a cancel is signed only for one of these, so the user's own orders
-- (their stop-losses above all) are never cancelled by the key. Recorded before sending; removed if Aster refuses it or
-- it isn't sent.
CREATE TABLE signer.aster_orders (
  account     TEXT NOT NULL,
  symbol      TEXT NOT NULL,
  client_id   TEXT NOT NULL,             -- recorded before the order is sent
  order_id    TEXT,                      -- Aster's, once it answers
  agent       TEXT NOT NULL,
  request     JSONB NOT NULL,            -- what was signed (side, type, size, prices): an order whose answer was lost is
                                         -- cancelled only once Aster shows that same order under the client id
  placed_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account, symbol, client_id)
);
CREATE INDEX aster_orders_order ON signer.aster_orders (account, symbol, order_id);

-- Margin settings this service changed and Aster accepted (isolated margin, leverage): an open in a market where the
-- account holds nothing is signed only if Aster shows them, or this service set them in the last few minutes.
CREATE TABLE signer.aster_settings (
  account     TEXT NOT NULL,
  symbol      TEXT NOT NULL,
  isolated_at TIMESTAMPTZ,
  leverage    INTEGER,
  leverage_at TIMESTAMPTZ,
  PRIMARY KEY (account, symbol)
);

-- Every Aster request signed, with what was checked.
CREATE TABLE signer.aster_signatures (
  id          BIGSERIAL PRIMARY KEY,
  agent       TEXT NOT NULL,
  account     TEXT NOT NULL,
  digest      TEXT NOT NULL,
  action      TEXT NOT NULL,
  request     TEXT NOT NULL,               -- the request as signed, signature aside
  checks      JSONB,
  signed_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX aster_signatures_agent ON signer.aster_signatures (agent, signed_at);

-- A grant that ended, told here by the trade service (endKey): its key then only reads, for at most an hour after this,
-- so the outcome of an order Aster's answer was lost for can still be read back before the key is shredded (approved by
-- the owner, 25 December 2026, docs/ASTER.md "Ended grants"). Never removed: a key once ended never writes again.
CREATE TABLE signer.aster_key_ends (
  key_id    TEXT PRIMARY KEY REFERENCES signer.agent_keys(key_id),
  ended_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- An open signed and held, not yet sent (send with hold, signer/aster.js): the trade service checks its own hold on the
-- grant and the copy, then has it sent (sendHeld) or dropped. Each is sent at most once (taken with DELETE … RETURNING),
-- and one not sent by send_by is dropped: never sent, so it stops counting against the user's 24 hours.
CREATE TABLE signer.aster_held (
  token         TEXT PRIMARY KEY,
  key_id        TEXT NOT NULL REFERENCES signer.agent_keys(key_id),
  account       TEXT NOT NULL,
  symbol        TEXT NOT NULL,
  client_id     TEXT NOT NULL,            -- the trade service's id for the open
  request       TEXT NOT NULL,            -- as signed
  notional_usd  NUMERIC NOT NULL,
  open_until    BIGINT NOT NULL,          -- the user's terms' end (ms): never sent at or after it
  send_by       BIGINT NOT NULL,          -- ms: never sent after it
  held_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
