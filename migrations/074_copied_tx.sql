-- A copy's position keeps the copied buy's transaction, so a sale by the wallet it copied, in that buy's block or later,
-- is found again on every pass of the trade service (missedSales), even if the moment it was recorded was missed (a
-- restart between the buy's commit and its check, the check's query failing). NULL: not a copy, or opened before this.
ALTER TABLE dex_budget_positions ADD COLUMN copied_tx TEXT;
ALTER TABLE meme_budget_positions ADD COLUMN copied_tx TEXT;
