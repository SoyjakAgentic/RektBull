-- A withdrawal's asset is one RektBull pays in (rewards/payouts.js ASSETS): never another name (second payouts audit, PO-2).
ALTER TABLE referral_withdrawals ADD CONSTRAINT referral_withdrawals_asset_known
  CHECK (asset IN ('sol', 'usdt_bsc', 'usdc_base', 'usdt_ethereum'));
