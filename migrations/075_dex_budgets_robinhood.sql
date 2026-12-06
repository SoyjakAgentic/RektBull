-- Copy budgets in DEX pools on Robinhood Chain too (the owner's choice, 6 December 2026; docs/BUDGET_ORDERS.md, "DEX
-- pools"): the chain list 068 fixed, widened.

ALTER TABLE dex_budgets DROP CONSTRAINT dex_budgets_chain_check;
ALTER TABLE dex_budgets ADD CONSTRAINT dex_budgets_chain_check CHECK (chain IN ('ethereum', 'arbitrum', 'base', 'bsc', 'robinhood'));
