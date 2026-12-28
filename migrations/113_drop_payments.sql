-- Safety Pro, AI credits and their allowance, credit top-ups (deposit addresses, direct top-ups, NOWPayments' checkout),
-- x402, prepaid passes, the monthly free points and paid runs are gone (cleanup of the services outside trading): RektBull
-- is paid only by fees on trades and claims that go through. Their tables go with them, and the columns that recorded
-- what a proposal or an automatic entry cost in AI credits. free_usage (daily free-use counters) stays. RektBull Points
-- are only ever earned now, so a points row is only ever a rebate. Pre-launch: nothing in them to keep.
DROP TABLE treasury_unmatched;
DROP TABLE direct_topups;
DROP TABLE deposits;
DROP TABLE invoices;
DROP TABLE watcher_cursors;
DROP TABLE hosted_invoices;
DROP TABLE pass_reminders;
DROP TABLE passes;
DROP TABLE ai_allowance_usage;
DROP TABLE ai_topups;
DROP TABLE period_usage;
DROP TABLE credit_ledger;
DROP TABLE runs;

ALTER TABLE accounts DROP COLUMN deposit_index;
DROP SEQUENCE deposit_index_seq;

ALTER TABLE ai_proposals DROP COLUMN price_usd, DROP COLUMN paid_from;
ALTER TABLE polymarket_auto_orders DROP COLUMN fee_usd, DROP COLUMN fee_paid_from;

DELETE FROM reward_points WHERE kind <> 'rebate';
ALTER TABLE reward_points DROP CONSTRAINT reward_points_kind_check;
ALTER TABLE reward_points ADD CONSTRAINT reward_points_kind_check CHECK (kind = 'rebate');
