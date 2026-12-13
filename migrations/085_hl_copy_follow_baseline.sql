-- What the trader held when this follow started ("side coin"): never copied to it, though the trader's shared snapshot may
-- not have caught up yet (a position opened just before the follow). Only the first comparison after the follow uses it.
ALTER TABLE hl_copy_follows ADD COLUMN baseline TEXT[];
