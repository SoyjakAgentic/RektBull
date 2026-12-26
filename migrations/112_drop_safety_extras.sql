-- The wallet monitor, the extension and its pre-sign check, Group Guard and the contract audit are gone (cleanup of the
-- services outside trading), so are their tables (005, 007, 018, 020). The alerts inbox (monitor_alerts) stays: every
-- agent's alerts go there; only its link to a watched wallet goes. Pre-launch: nothing in them to keep.
ALTER TABLE monitor_alerts DROP COLUMN wallet_id;
DROP TABLE monitored_wallets;
DROP TABLE extension_tokens;
DROP TABLE guard_counts;
DROP TABLE guard_groups;
DROP TABLE audit_reports;
