/**
 * Signing guard audit GD-7: an automatic-trading key's approval is checked for who and what, never for where from and
 * until when.
 *
 * public/guard.js checkTyped, Aster `ApproveAgent`: the agent must be one the page registered (for automatic trading,
 * the API's word, docs/SIGNING_GUARD.md "Values the page made") and CanWithdraw/CanSpotTrade false. `IpWhitelist` and
 * `Expired` are not read. The IP lock (ASTER_AGENT_IP_WHITELIST) and the 30-day term are what CLAUDE.md's owner-approved
 * exception rests on ("locked to RektBull's own outbound address … at most 30 days"); src/aster/relay.js checks both,
 * but only for a request that goes through RektBull's relay, which a compromised API simply doesn't use: it posts the
 * user's signed ApproveAgent to Aster itself. So the API's key is approved usable from anywhere, for years.
 * Hyperliquid's `ApproveAgent` passes any key named `rektbull-auto` (documented), and also with no `valid_until` in its
 * name, which Hyperliquid treats as never expiring (CLAUDE.md: "at most 30 days").
 *
 * Expected (safe) behaviour asserted here: an Aster approval names RektBull's pinned IP list and ends within 30 days; a
 * Hyperliquid `rektbull-auto` approval carries a valid_until within 30 days.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const env = require('../src/config/env');
const guardPins = require('../src/pages/guardPins');
const A = require('../public/aster-core');
const H = require('../public/hl-core');
const { createGuard } = require('../public/guard');

const addr = n => '0x' + n.repeat(20);
const USER = addr('ab');
const KEY = addr('a7'); // the key the API names for automatic trading
const pins = JSON.parse(JSON.stringify(guardPins.build({ ...env, asterAgentIpWhitelist: '203.0.113.7' }))); // RektBull's outbound address, pinned
const g = createGuard({ pins, ethers, location: { host: 'rektbull.test', origin: 'https://rektbull.test', pathname: '/aster' } });
const sign = (td, chainId) => g.evm('eth_signTypedData_v4', [USER, JSON.stringify(td)], { address: USER, chainId });
const blocked = (p, what) => assert.rejects(p, err => err.code === 'rb_guard', `the guard signed ${what}`);
const DAY = 86400000;
const aster = params => A.userRequest('ApproveAgent', params, { user: USER, network: 'mainnet', at: 1 }).typed;
g.expect('given', KEY); // as public/aster-auto.js does with the API's key.agent_address

test('GD-7 control: the approval RektBull\'s page builds passes (the IP lock, 30 days)', async () => {
  await sign(aster(A.approveAgentParams({ agentAddress: KEY, expired: Date.now() + 30 * DAY - 600000, name: A.AUTO_AGENT_NAME, ipWhitelist: '203.0.113.7' })), 56);
});

test('GD-7a: an Aster approval of the API\'s key with no IP lock is refused', async () => {
  await blocked(sign(aster(A.approveAgentParams({ agentAddress: KEY, expired: Date.now() + 30 * DAY - 600000, name: A.AUTO_AGENT_NAME, ipWhitelist: '' })), 56),
    'an Aster ApproveAgent of the API\'s key usable from any IP address');
});

test('GD-7b: an Aster approval of the API\'s key for ten years is refused', async () => {
  await blocked(sign(aster(A.approveAgentParams({ agentAddress: KEY, expired: Date.now() + 3650 * DAY, name: A.AUTO_AGENT_NAME, ipWhitelist: '203.0.113.7' })), 56),
    'an Aster ApproveAgent lasting ten years');
});

test('GD-7c: a Hyperliquid rektbull-auto approval with no expiry is refused', async () => {
  const t = H.userTypedData({ ...H.approveAgentAction({ mainnet: true, signatureChainId: 42161, agentAddress: addr('42'), name: 'rektbull-auto', validUntilMs: Date.now() + DAY, nonce: 1 }), agentName: 'rektbull-auto' });
  await blocked(sign({ domain: t.domain, primaryType: t.primaryType, types: t.types, message: t.message }, 42161),
    'a Hyperliquid ApproveAgent of an unknown key named rektbull-auto, with no valid_until (never expires)');
});
