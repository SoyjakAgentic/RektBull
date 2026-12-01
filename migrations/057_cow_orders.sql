-- CoW Swap orders (docs/COWSWAP.md): each checked quote the user was given, the order their wallet signed, and how it
-- ended. RektBull's fee is a CoW partner fee carried in the order's appData (app_data, hashed into the signed order):
-- CoW takes it at settlement, only if the order fills, and pays it out weekly in WETH on Ethereum to the fee wallet,
-- keeping CoW DAO's share. fee_usd is RektBull's net share, an estimate, counted (and rebated in Points) on a fill.

CREATE TABLE cow_orders (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id         BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  chain              TEXT NOT NULL,
  side               TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
  token              TEXT NOT NULL,                  -- the token bought or sold
  base               TEXT NOT NULL,                  -- the base asset's symbol (USDC, WETH, …)
  wallet             TEXT NOT NULL,                  -- the owner, and always the receiver
  sell_token         TEXT NOT NULL,
  buy_token          TEXT NOT NULL,
  sell_amount        NUMERIC(78) NOT NULL,           -- what the order sells, network costs included (signed fee is 0)
  quoted_buy_amount  NUMERIC(78) NOT NULL,           -- CoW's quote, before RektBull's fee and the slippage allowance
  min_buy_amount     NUMERIC(78) NOT NULL,           -- the signed limit: never less than this arrives
  sell_decimals      SMALLINT NOT NULL,
  buy_decimals       SMALLINT NOT NULL,
  sell_symbol        TEXT,
  buy_symbol         TEXT,
  value_usd          NUMERIC NOT NULL,               -- what the trade is worth, at the quote
  network_cost       NUMERIC(78) NOT NULL,           -- CoW's estimate of the gas solvers pay, in the sell token
  fee_bps            INTEGER NOT NULL,               -- RektBull's partner fee (0 when none was carried)
  fee_usd            NUMERIC NOT NULL DEFAULT 0,     -- RektBull's share after CoW DAO's, estimated
  slippage_bps       INTEGER NOT NULL,
  app_data           TEXT NOT NULL,                  -- the full appData JSON
  app_data_hash      TEXT NOT NULL,
  quote_id           BIGINT,
  order_data         JSONB NOT NULL,                 -- the order the wallet signs (EIP-712, GPv2Settlement's domain)
  checks             JSONB NOT NULL,
  valid_to           TIMESTAMPTZ NOT NULL,
  status             TEXT NOT NULL DEFAULT 'quoted' CHECK (status IN ('quoted', 'open', 'filled', 'cancelled', 'expired', 'failed')),
  status_detail      TEXT,
  uid                TEXT,                           -- CoW's order uid, once placed
  executed_sell      NUMERIC(78),
  executed_buy       NUMERIC(78),
  tx_hash            TEXT,                           -- the settlement that filled it
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  placed_at          TIMESTAMPTZ,
  finished_at        TIMESTAMPTZ,
  checked_at         TIMESTAMPTZ
);
CREATE INDEX cow_orders_account ON cow_orders (account_id, created_at DESC);
CREATE INDEX cow_orders_open ON cow_orders (status) WHERE status = 'open';
CREATE UNIQUE INDEX cow_orders_uid ON cow_orders (uid) WHERE uid IS NOT NULL;
