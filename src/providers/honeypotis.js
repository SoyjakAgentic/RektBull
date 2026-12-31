/**
 * Honeypot.is (https://docs.honeypot.is/): a simulated buy and sale of an EVM token on its Uniswap v2/v3-style pool,
 * with the taxes it found. Free and keyless; Ethereum, BNB Chain and Base only. RektBull reads it only when GoPlus
 * didn't answer (services/tokenRisk.js), as a second source for the honeypot and tax figures that 0x's probe gives
 * first. Off until the owner has Honeypot.is's permission (HONEYPOT_IS_ENABLED; docs/TOKEN_CHECKS.md): its API terms
 * bar making its functions available to third parties. Every call is counted (providers/usage) and an answer is kept
 * as long as the scan it's part of.
 */
const axios = require('axios');
const env = require('../config/env');
const { track } = require('./usage');
const { cached } = require('../lib/cache');

const URL = 'https://api.honeypot.is/v2/IsHoneypot';
const CHAINS = { ethereum: 1, bsc: 56, base: 8453 };

const pctOf = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 100) / 100);

/** What Honeypot.is found, cut to what the scan uses: { source, honeypot, simulated, buy_tax_pct, sell_tax_pct, risk }. */
function shape(d) {
  if (!d || typeof d !== 'object') throw new Error('Honeypot.is: no answer');
  if (d.simulationSuccess !== true) {
    // A honeypot it reports stands even when its own trade couldn't run; "not a honeypot" counts only from a simulation.
    return { source: 'Honeypot.is', simulated: false, honeypot: d.honeypotResult?.isHoneypot === true ? true : null,
      honeypot_reason: d.honeypotResult?.honeypotReason ? String(d.honeypotResult.honeypotReason).slice(0, 200) : null, buy_tax_pct: null, sell_tax_pct: null,
      note: `Honeypot.is couldn't simulate a trade${d.simulationError ? ` (${String(d.simulationError).slice(0, 120)})` : ''}` };
  }
  const sim = d.simulationResult || {};
  return {
    source: 'Honeypot.is', simulated: true,
    honeypot: d.honeypotResult?.isHoneypot === true ? true : d.honeypotResult?.isHoneypot === false ? false : null,
    honeypot_reason: d.honeypotResult?.honeypotReason ? String(d.honeypotResult.honeypotReason).slice(0, 200) : null,
    buy_tax_pct: pctOf(sim.buyTax), sell_tax_pct: pctOf(sim.sellTax), transfer_tax_pct: pctOf(sim.transferTax),
    risk: typeof d.summary?.risk === 'string' ? d.summary.risk : null,
  };
}

/**
 * Honeypot.is's simulation of a token, or { not_checked: why }. Never throws. ttl: how long an answer is kept (the
 * scan's own, so a checks service scan is never older than its own limit).
 */
async function check(chain, token, { ttl = 6 * 3600, timeout = 10000 } = {}) {
  if (!env.honeypotIsEnabled) return { not_checked: 'Honeypot.is is off (HONEYPOT_IS_ENABLED)' };
  const chainID = CHAINS[chain];
  if (!chainID) return { not_checked: 'Honeypot.is covers only Ethereum, BNB Chain and Base' };
  try {
    return await cached(`honeypotis:${ttl}:${chain}:${String(token).toLowerCase()}`, ttl, async () => {
      const d = await track('honeypotis', async () => (await axios.get(URL, { params: { address: token, chainID }, timeout })).data);
      return shape(d);
    });
  } catch (err) {
    const said = err.response?.data?.error;
    return { not_checked: `Honeypot.is: ${said ? String(said).slice(0, 160) : err.message}` };
  }
}

module.exports = { check, shape, CHAINS };
