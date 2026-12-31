/**
 * Token checks for the desks: the contract risk scan (tokenRisk) and its
 * verdict, no AI (quickCheck), shared by the Trade desk, the budgets, the
 * checks service and the agents.
 *
 * Scans are cached for 6 hours, so popular tokens cost one set of provider
 * calls however many people and desks check them.
 */
const tokenRisk = require('./tokenRisk');
const { SCAN_CHAINS } = tokenRisk;
const { cached } = require('../lib/cache');

const SCAN_TTL = 6 * 60 * 60;

const isEvmAddress = a => /^0x[0-9a-fA-F]{40}$/.test(a);
const isSolanaMint = a => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);

/** The checked { chain, token } from a request body, or { error }. */
function parseTarget(body = {}) {
  const chain = String(body.chain || '').toLowerCase();
  const raw = String(body.token_address || body.token || '').trim();
  if (!SCAN_CHAINS.includes(chain)) return { error: `chain must be one of: ${SCAN_CHAINS.join(', ')}` };
  if (chain === 'solana' ? !isSolanaMint(raw) : !isEvmAddress(raw)) {
    return { error: chain === 'solana' ? 'token_address must be a Solana mint address' : 'token_address must be a contract address (0x and 40 hex characters)' };
  }
  return { chain, token: chain === 'solana' ? raw : raw.toLowerCase() };
}

// ttl: how old a scan may be. The checks service signs on one at most CHECKS_COIN_SCAN_TTL_SECONDS old (CK2-4).
async function scan(chain, token, ttl = SCAN_TTL) {
  return cached(ttl === SCAN_TTL ? `scan:${chain}:${token}` : `scan:${ttl}:${chain}:${token}`, ttl, async () => {
    const out = await tokenRisk.scanToken({ chain, token_address: token });
    if (out.error) throw Object.assign(new Error(out.error), { status: 400 });
    return out;
  });
}

/**
 * Every check that couldn't run, with its reason, so a result never looks
 * complete when it isn't: [{ check: 'goplus', reason: 'GoPlus does not cover this chain' }].
 */
function notChecked(checks = {}, market = null) {
  const out = [];
  const walk = (name, v, depth) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return;
    if (v.not_checked) return out.push({ check: name, reason: v.not_checked });
    if (typeof v.incomplete === 'string') out.push({ check: name, reason: v.incomplete });
    if (depth < 2) for (const [k, sub] of Object.entries(v)) walk(`${name}.${k}`, sub, depth + 1);
  };
  for (const [k, v] of Object.entries(checks)) walk(k, v, 0);
  if (market?.not_checked) out.push({ check: 'market', reason: market.not_checked });
  return out;
}

async function quickCheck({ chain, token, ttl }) {
  const s = await scan(chain, token, ttl);
  return {
    chain, token, checked_at: s.checked_at, verdict: s.verdict,
    ...(s.incomplete ? { incomplete: s.incomplete } : {}),
    flags: s.flags.filter(f => f.severity !== 'info'),
    disagreements: s.disagreements,
    not_checked: notChecked(s.checks),
    note: s.note,
  };
}

// The parts of the token scan a buy RektBull decides needs to have run: a coin one of them couldn't check is refused,
// not passed on what's left. The checks service's rule (CK2-2), now the budgets' and the sniper's too (trade service
// second audit, TS-4). On Solana the holder concentration counts as well (a high risk over 80%, its only read of who
// holds the coin), as do the mint and Jupiter's sell-back probe.
const MUST_RUN = {
  evm: { goplus: 'GoPlus', source: 'the explorer (its source)', ownership: 'the RPC (its owner and whether it can be replaced)', trading: '0x (buying it and selling it back)' },
  solana: { mint: 'the Solana RPC (the mint)', holders: 'the Solana RPC (the largest holders)', trading: 'Jupiter (buying it and selling it back)' },
};

/** What a quickCheck result left out of the parts a buy needs, each "source: reason" (empty when they all ran). */
function mustRunGaps(chain, risk) {
  const want = MUST_RUN[chain === 'solana' ? 'solana' : 'evm'];
  return (risk?.not_checked || []).filter(n => want[String(n.check).split('.')[0]]).map(n => `${want[String(n.check).split('.')[0]]}: ${n.reason}`);
}

/**
 * The token check of a buy RektBull decides, as one check row: { ok, row, reason }. Refused when the scan couldn't run,
 * ran only in part (mustRunGaps), or found a critical or high risk; each says why.
 */
function buyCheck(chain, risk, { ranNote = 'no critical or high risk' } = {}) {
  const source = 'RektBull\'s token check';
  if (risk.incomplete) return { ok: false, row: { check: 'token_risk', ok: false, detail: `couldn't run: ${risk.incomplete}`, source }, reason: `The token check couldn't run (${risk.incomplete}).` };
  const gaps = mustRunGaps(chain, risk);
  if (gaps.length) return { ok: false, row: { check: 'token_risk', ok: false, detail: `couldn't run in full: ${gaps.join('; ')}`, source }, reason: `The token check couldn't run in full (${gaps[0]}).` };
  const bad = (risk.flags || []).filter(f => f.severity === 'critical' || f.severity === 'high');
  if (bad.length) return { ok: false, row: { check: 'token_risk', ok: false, detail: bad.map(f => f.title).join('; '), source }, reason: `The token check found ${bad[0].severity === 'critical' ? 'a critical' : 'a high'} risk: ${bad[0].title}.` };
  return { ok: true, row: { check: 'token_risk', ok: true, detail: `verdict ${risk.verdict}, ${ranNote}`, source }, reason: null };
}

module.exports = { parseTarget, scan, quickCheck, notChecked, MUST_RUN, mustRunGaps, buyCheck };
