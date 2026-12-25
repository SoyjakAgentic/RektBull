/**
 * Aster automatic trading on an account's own key, for tests: the key made and sealed by the signing service (run
 * in-process, under the stand-in KMS of test/helpers/fakeKms.js), the terms the user's wallet signs for it
 * (public/aster-core.js), and what a stand-in Aster answers about the keys an account approved.
 *   - signedTerms: the terms a wallet signs for a key;
 *   - agents: a stand-in for Aster's approveAgent, delAgent and agent list (call it first in a transport);
 *   - grant: an account's own key made, its terms signed and its approval granted, through aster/auto.js.
 */
const A = require('../../public/aster-core.js');

const DAY = 86400000;

async function signedTerms(by, { agent, limits, thin = false, validUntil = Date.now() + 30 * DAY - 120000, issuedAt = Date.now(), account = by.address, chainId = 56 }) {
  const td = A.termsTypedData({ venue: A.TERMS_VENUE, account, agent, validUntil, maxTradeUsd: limits.max_trade_usd, maxDayUsd: limits.max_day_usd,
    maxLeverage: limits.max_leverage, markets: limits.markets || [], thinMarkets: thin, issuedAt }, chainId);
  return { terms: td.message, chain_id: chainId, signature: await by.signTypedData(td.domain, td.types, td.message) };
}

/**
 * Aster's answers about agents, kept in `approved` (user → address → the key as Aster lists it): the list only to a key
 * the account approved, as Aster answers it. Returns null for any other request.
 */
function agents(approved, { method, path, p }) {
  const ok = data => ({ status: 200, data });
  if (path === '/fapi/v3/approveAgent') {
    (approved[p.user] ||= new Map()).set(p.agentAddress.toLowerCase(), { agentAddress: p.agentAddress, agentName: p.agentName, ipWhitelist: p.ipWhitelist, expired: Number(p.expired), canSpotTrade: p.canSpotTrade === 'true', canPerpTrade: p.canPerpTrade === 'true', canWithdraw: p.canWithdraw === 'true' });
    return ok({ code: 200, msg: 'success' });
  }
  if (path === '/fapi/v3/agent' && method === 'DELETE') { approved[p.user]?.delete(String(p.agentAddress).toLowerCase()); return ok({ code: 200, msg: 'success' }); }
  if (path === '/fapi/v3/agent') return (approved[p.user] || new Map()).has(String(p.signer).toLowerCase()) ? ok([...approved[p.user].values()]) : { status: 401, data: { code: -2015, msg: 'Invalid API-key, IP, or permissions for action.' } };
  return null;
}

/** The account's own key made, its terms signed by `user` and its approval granted: aster/auto.js's grant. */
async function grant(acct, user, { limits, ips, days = 20, thin = false }) {
  const keys = require('../../src/aster/agentKeys');
  await keys.prepare(acct);
  await keys.provision();
  const key = await keys.current(acct);
  if (key?.status !== 'ready') throw new Error(`the key wasn't made: ${JSON.stringify(key)}`);
  const expired = Date.now() + days * DAY;
  const r = A.userRequest('ApproveAgent', A.approveAgentParams({ agentAddress: key.agent_address, expired, name: A.AUTO_AGENT_NAME, ipWhitelist: ips }), { user: acct.wallet });
  const signed = A.userBody(r.params, await user.signTypedData(r.typed.domain, r.typed.types, r.typed.message));
  const terms = await signedTerms(user, { agent: key.agent_address, limits, thin, validUntil: expired - 60000 });
  return require('../../src/aster/auto').grant(acct, { terms, signed });
}

module.exports = { signedTerms, agents, grant };
