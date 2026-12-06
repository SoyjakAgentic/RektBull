-- A copy's position keeps the copied buy's transaction and its block, so a sale by the wallet it copied, in that block
-- or later, is found again on every pass of the trade service (missedSales), even if the moment it was recorded was
-- missed (a restart between the buy's commit and its check, the check's query failing). The block is kept on the
-- position because wallet_trades rows are deleted after 35 days (privacy/retention.js), and a copy can stay open longer.
-- NULL: not a copy, or opened before this; such a position's sale is requested only as the tracker records it.
ALTER TABLE dex_budget_positions ADD COLUMN copied_tx TEXT, ADD COLUMN copied_block BIGINT;
ALTER TABLE meme_budget_positions ADD COLUMN copied_tx TEXT, ADD COLUMN copied_block BIGINT;
