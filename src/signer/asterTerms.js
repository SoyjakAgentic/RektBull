/**
 * The terms of a user's automatic trading on Aster, signed by their own wallet (EIP-712, public/aster-core.js): the key
 * they cover (that grant's own agent), until when, the per-trade and 24-hour amounts, the leverage cap, the markets, and
 * whether they chose thin markets. The signing service checks every automatic Aster request against these
 * (signer/aster.js), never against what RektBull's database says.
 */
const env = require('../config/env');
const A = require('../../public/aster-core.js');

const DAY = 86400000;
const MAX_DAYS = A.MAX_AUTO_DAYS;
const MIN_ORDER_USD = 5;
const SIG = /^0x[0-9a-fA-F]{130}$/;
const SYMBOL = /^[A-Z0-9]{2,20}$/;

class TermsRefused extends Error {
  constructor(message, status = 422, code = 'bad_terms') { super(message); this.status = status; this.code = code; }
}
const no = (m, status, code) => { throw new TermsRefused(m, status, code); };

const marketList = t => (t.markets ? String(t.markets).split(',') : null);

/**
 * Checks signed terms and returns them as signed: { terms, chainId, signature, markets, thin }. Refuses terms that are
 * malformed, for another venue, account or key, or not signed by the account's own wallet. fresh: also refuse terms
 * signed over 10 minutes ago (when first received).
 */
function verify(body, { account, agent = null, now = Date.now(), fresh = false } = {}) {
  const raw = body?.terms;
  if (!raw || typeof raw !== 'object') no('The terms are missing.', 400, 'bad_request');
  const chainId = Number(body.chain_id);
  if (!Number.isSafeInteger(chainId) || chainId < 1) no('chain_id must be the chain your wallet signed on.', 400, 'bad_request');
  if (!SIG.test(String(body.signature || ''))) no('signature must be the 65-byte signature, in hex.', 400, 'bad_request');
  let t;
  try { t = A.termsMessage(raw); } catch (err) { no(`The terms couldn't be read: ${err.message}`, 400, 'bad_request'); }
  if (t.venue !== A.TERMS_VENUE) no(`These terms are for ${t.venue}, not ${A.TERMS_VENUE}.`);
  if (t.account.toLowerCase() !== String(account).toLowerCase()) no('These terms are for another account.', 403, 'wrong_account');
  if (agent && t.agent.toLowerCase() !== String(agent).toLowerCase()) no('These terms are for another key than this grant\'s.', 422, 'wrong_agent');
  if (t.agent.toLowerCase() === t.account.toLowerCase()) no('A key can\'t be its own account.', 400, 'bad_request');
  const int = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
  if (!int(t.maxTradeUsd, MIN_ORDER_USD, 1e6)) no(`The per-trade amount must be $${MIN_ORDER_USD} to $1,000,000.`);
  if (!int(t.maxDayUsd, t.maxTradeUsd, 1e7)) no('The 24-hour amount must be at least the per-trade amount and at most $10,000,000.');
  // This service's cap applies when terms arrive, and to every open (Math.min where it opens): never to stored terms, so a
  // lower cap set later never blocks a close, a stop, a cancel or a sweep for terms already signed (second audit, SG2-5).
  if (!int(t.maxLeverage, 1, fresh ? env.asterAutoMaxLeverage : 1000)) no(`The leverage cap must be a whole number from 1 to ${env.asterAutoMaxLeverage}.`);
  const markets = marketList(t);
  if (markets && (markets.length > 50 || !markets.every(m => SYMBOL.test(m)))) no('The markets must be up to 50 Aster markets, such as BTCUSDT, or none for any.');
  if (!int(t.validUntil, now, now + MAX_DAYS * DAY + 10 * 60 * 1000)) no(`The terms must end within ${MAX_DAYS} days, and not be over.`);
  if (!int(t.issuedAt, 0, now + 2 * 60 * 1000)) no('The terms are dated in the future.');
  if (fresh && t.issuedAt < now - 10 * 60 * 1000) no('These terms were signed over 10 minutes ago. Sign them again.', 422, 'stale_terms');
  let signer;
  try { signer = A.recoverTerms(t, chainId, body.signature); } catch { no('The terms\' signature couldn\'t be read.', 400, 'bad_request'); }
  if (signer !== String(account).toLowerCase()) no('These terms aren\'t signed by the wallet they name. Sign them with that wallet.', 403, 'wrong_signer');
  return { terms: t, chainId, signature: body.signature, markets, thin: t.thinMarkets === true };
}

/** The terms in the shape the API shows. */
const present = t => t && ({
  agent: String(t.agent).toLowerCase(), valid_until: t.validUntil, max_trade_usd: t.maxTradeUsd, max_day_usd: t.maxDayUsd,
  max_leverage: t.maxLeverage, markets: marketList(t), thin_markets: t.thinMarkets === true, issued_at: t.issuedAt,
});

module.exports = { verify, present, TermsRefused, MAX_DAYS, MIN_ORDER_USD };
