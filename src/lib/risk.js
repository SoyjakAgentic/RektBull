'use strict';
/**
 * The line every "most you can lose" shows after its own concrete limit (Hyperliquid, Aster, Polymarket, budgets):
 * the limit says how much, this says that losing it is a real possibility. The budget pages' live previews
 * (public/sniper.js, public/evm-budgets.js, public/dex-budgets.js) show the same words.
 */
const RISK_LINE = 'Trading is risky: only use money you can afford to lose.';
module.exports = { RISK_LINE };
