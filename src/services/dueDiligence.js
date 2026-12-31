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
const cache = require('../lib/cache');
const { cached } = cache;

const SCAN_TTL = 6 * 60 * 60;
const FAST_TTL = 60; // a click's scan whose GoPlus was cut short: kept a minute, for clicks only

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

const scanKey = (chain, token, ttl) => (ttl === SCAN_TTL ? `scan:${chain}:${token}` : `scan:${ttl}:${chain}:${token}`);
const run = async (chain, token, opts) => {
  const out = await tokenRisk.scanToken({ chain, token_address: token, ...opts });
  if (out.error) throw Object.assign(new Error(out.error), { status: 400 });
  return out;
};

/**
 * ttl: how old a scan may be. The checks service signs on one at most CHECKS_COIN_SCAN_TTL_SECONDS old (CK2-4).
 * fast (a Trade desk click, docs/TOKEN_CHECKS.md): a kept full scan if there is one; otherwise GoPlus is waited for
 * only a moment once RektBull's own checks are done. A scan GoPlus answered in time is a full one and kept as one; one it
 * didn't is kept a minute under its own key, which only clicks read, so a buy RektBull decides never runs on it.
 */
async function scan(chain, token, ttl = SCAN_TTL, { fast = false } = {}) {
  const key = scanKey(chain, token, ttl);
  if (!fast || chain === 'solana') return cached(key, ttl, () => run(chain, token, { ttl }));
  const full = await cache.get(key);
  if (full !== undefined) return full;
  return cached(`scan:fast:${chain}:${token}`, FAST_TTL, async () => {
    const out = await run(chain, token, { ttl, fast: true });
    if (out.checks?.goplus?.source) await cache.set(key, out, ttl);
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

/**
 * Who checked it, in a line: GoPlus and RektBull's own checks, or RektBull's own alone (with what stood in for GoPlus),
 * as the Trade desk shows it (docs/TOKEN_CHECKS.md). null on Solana, where GoPlus isn't read.
 */
function checkedBy(s) {
  if (s.chain === 'solana') return null;
  const gp = s.checks?.goplus || {};
  if (gp.source) return 'RektBull\'s own checks and GoPlus';
  const standIns = [s.checks?.own_holders?.source && 'its own read of the largest holders', s.checks?.honeypot_is?.simulated && 'Honeypot.is\'s simulated trade'].filter(Boolean);
  return `checked by RektBull only (GoPlus: ${gp.not_checked || 'not read'})${standIns.length ? `; standing in: ${standIns.join(' and ')}` : ''}`;
}

/**
 * RugCheck's summary as a check, from what was read ahead of time (providers/rugcheck.js), with its risks as flags of
 * at most medium: a second source beside RektBull's own Solana reads, never a reason on its own to refuse a buy.
 * Not read yet: a read starts in the background, and the check says so.
 */
async function rugcheckPart(mint) {
  const rc = require('../providers/rugcheck');
  const known = await rc.known(mint).catch(() => null);
  if (!known) {
    rc.warm(mint);
    return { check: { not_checked: 'RugCheck is read ahead of time and hasn\'t been read for this coin yet' }, flags: [] };
  }
  const flags = known.risks.filter(r => r.level === 'danger' || r.level === 'warn').map(r => ({
    id: `rugcheck:${r.name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`,
    severity: r.level === 'danger' ? 'medium' : 'low',
    title: `RugCheck: ${r.name}`,
    evidence: `${r.description}${r.value ? ` (${r.value})` : ''}`,
    source: 'RugCheck',
  }));
  return { check: known, flags };
}

const RANK = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

async function quickCheck({ chain, token, ttl, fast = false }) {
  const s = await scan(chain, token, ttl, { fast });
  const rc = chain === 'solana' ? await rugcheckPart(token) : null;
  const checks = rc ? { ...s.checks, rugcheck: rc.check } : s.checks;
  const flags = [...s.flags, ...(rc ? rc.flags : [])].filter(f => f.severity !== 'info').sort((a, b) => RANK[b.severity] - RANK[a.severity]);
  // RugCheck's flags are at most medium: they can raise a verdict only to medium, never to high or critical.
  const verdict = rc && rc.flags.length && RANK[s.verdict] !== undefined && RANK[flags[0].severity] > RANK[s.verdict] ? flags[0].severity : s.verdict;
  const by = checkedBy(s);
  return {
    chain, token, checked_at: s.checked_at, verdict,
    ...(s.incomplete ? { incomplete: s.incomplete } : {}),
    flags,
    disagreements: s.disagreements,
    not_checked: notChecked(checks),
    stand_ins: { goplus: !!(s.checks?.goplus?.not_checked && s.checks?.own_holders && !s.checks.own_holders.not_checked) },
    ...(by ? { checked_by: by } : {}),
    note: s.note,
  };
}

// The parts of the token scan a buy RektBull decides needs to have run: a coin one of them couldn't check is refused,
// not passed on what's left. The checks service's rule (CK2-2), now the budgets' and the sniper's too (trade service
// second audit, TS-4). On Solana the holder concentration counts as well (a high risk over 80%, its only read of who
// holds the coin), as do the mint and Jupiter's sell-back probe.
//
// GoPlus has a stand-in (the owner's decision, 25 December 2026; docs/TOKEN_CHECKS.md): when it doesn't answer, RektBull's
// own read of the largest holders (Blockscout and the RPC) takes its place, since the rest of what GoPlus adds is read by
// RektBull's own checks (the sale back, the source and its powers, the bytecode). A coin neither could check is refused.
const MUST_RUN = {
  evm: { goplus: 'GoPlus', source: 'the explorer (its source)', ownership: 'the RPC (its owner and whether it can be replaced)', trading: '0x (buying it and selling it back)' },
  solana: { mint: 'the Solana RPC (the mint)', holders: 'the Solana RPC (the largest holders)', trading: 'Jupiter (buying it and selling it back)' },
};
const STAND_INS = { goplus: { check: 'own_holders', name: 'RektBull\'s own read of the largest holders (standing in for GoPlus)' } };

/** What a quickCheck result left out of the parts a buy needs, each "source: reason" (empty when they all ran). */
function mustRunGaps(chain, risk) {
  const want = MUST_RUN[chain === 'solana' ? 'solana' : 'evm'];
  const missing = risk?.not_checked || [];
  const out = [];
  for (const n of missing) {
    const part = String(n.check).split('.')[0];
    if (!want[part]) continue;
    const alt = chain === 'solana' ? null : STAND_INS[part];
    if (alt && risk?.stand_ins?.[part]) continue; // its stand-in ran
    out.push(`${want[part]}: ${n.reason}`);
    if (alt) {
      const why = missing.find(m => String(m.check).split('.')[0] === alt.check);
      out.push(`${alt.name}: ${why ? why.reason : 'not run'}`);
    }
  }
  return out;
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
  const standIn = risk.stand_ins?.goplus && !/GoPlus didn't answer/.test(ranNote) && risk.checked_by ? `; ${risk.checked_by}` : '';
  return { ok: true, row: { check: 'token_risk', ok: true, detail: `verdict ${risk.verdict}, ${ranNote}${standIn}`, source }, reason: null };
}

module.exports = { parseTarget, scan, quickCheck, notChecked, checkedBy, MUST_RUN, STAND_INS, mustRunGaps, buyCheck };
