-- A meme order fill failed because the usual way refused it, or refused an earlier fill from the same executor
-- (src/trade/memeOrders.js, sendPublicly): a node or relay may still hold it and land it once its nonce's gap is filled.
-- Until recheck_until, the confirmation pass reads its receipt again and records it if it landed (OPEN_ITEMS 12).
ALTER TABLE meme_order_fills ADD COLUMN recheck_until TIMESTAMPTZ;
CREATE INDEX meme_order_fills_recheck ON meme_order_fills (recheck_until) WHERE recheck_until IS NOT NULL;
