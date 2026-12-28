-- When a GMX automatic order's last request to the signing service went unanswered (src/gmx/auto.js): while that
-- request could still be signing (5 minutes, as for a row left 'sending'), the order keeps its claim on the key's nonce;
-- after that, with nothing signed for it, it gives the claim back (#260 review).
ALTER TABLE gmx_auto_intents ADD COLUMN unanswered_at TIMESTAMPTZ;
