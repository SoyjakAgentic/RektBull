/**
 * Signing guard audit GD-9: "unlimited" is refused for a transaction's approval but not for the same approval signed as
 * a permit, and "exact amount" means anything under 2^159.
 *
 * public/guard.js approval(): an approval of 2^159 or more is refused unless the spender is pinned `unlimited`. The
 * typed-data branch for Permit / Permit2 (checkTyped, the `['Permit', 'PermitSingle', …]` list) checks only that the
 * spender is pinned: an EIP-2612 Permit of MaxUint256, or a Permit2 PermitSingle of 2^160-1 with no expiry, to a
 * spender RektBull only ever approves for an exact amount (0x's AllowanceHolder, GMX's Router, CoW's vault relayer, LI.FI)
 * passes. A permit is a signature anyone can submit, so it needs no transaction from the user. GMX's Router is the one
 * that matters most: GMX subaccount keys (automatic trading) pull collateral through it, and docs/GMX.md promises the
 * user's approvals to it are exact ("never unlimited"), which is what bounds "the most a user can lose".
 *
 * Fixed: RektBull's pages never sign a permit, so the guard refuses every one (and Permit2 allowances); an approval to
 * GMX's Router is held to the amount the page registered for it (expect('allowance')).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const env = require('../src/config/env');
const guardPins = require('../src/pages/guardPins');
const gmx = require('../src/gmx/constants');
const { createGuard } = require('../public/guard');

const addr = n => '0x' + n.repeat(20);
const USER = addr('ab');
const AH = '0x0000000000001ff3684f28c67538d4d072c22734';
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const USDC_ARB = gmx.ADDRESSES.usdc;
const pins = JSON.parse(JSON.stringify(guardPins.build({ ...env })));
const g = createGuard({ pins, ethers, location: { host: 'rektbull.test', origin: 'https://rektbull.test', pathname: '/gmx' } });
const sign = td => g.evm('eth_signTypedData_v4', [USER, JSON.stringify(td)], { address: USER, chainId: 42161 });
const send = (to, data) => g.evm('eth_sendTransaction', [{ from: USER, to, data, value: '0x0' }], { address: USER, chainId: 42161 });
const blocked = (p, what) => assert.rejects(p, err => err.code === 'rb_guard', `the guard signed ${what}`);
const ERC20 = new ethers.Interface(['function approve(address,uint256)']);
const P2 = new ethers.Interface(['function approve(address token, address spender, uint160 amount, uint48 expiration)']);
const permit = (spender, value) => ({ domain: { name: 'USD Coin', version: '2', chainId: 42161, verifyingContract: USDC_ARB }, types: {}, primaryType: 'Permit', message: { owner: USER, spender, value: String(value), nonce: '0', deadline: String(2n ** 255n) } });
const permitSingle = (spender, amount) => ({ domain: { name: 'Permit2', chainId: 42161, verifyingContract: PERMIT2 }, types: {}, primaryType: 'PermitSingle', message: { details: { token: USDC_ARB, amount: String(amount), expiration: String(2n ** 48n - 1n), nonce: '0' }, spender, sigDeadline: String(2n ** 255n) } });

test('GD-9 control: the transaction forms are refused (all of a token) and an exact permit passes', async () => {
  assert.ok(pins.evm[42161].spenders[gmx.ADDRESSES.router] && !pins.evm[42161].spenders[gmx.ADDRESSES.router].unlimited);
  await assert.rejects(send(USDC_ARB, ERC20.encodeFunctionData('approve', [gmx.ADDRESSES.router, ethers.MaxUint256])), /all of a token/);
  await assert.rejects(send(PERMIT2, P2.encodeFunctionData('approve', [USDC_ARB, AH, 2n ** 160n - 1n, 2n ** 48n - 1n])), /through Permit2/);
  await send(PERMIT2, P2.encodeFunctionData('approve', [USDC_ARB, AH, 0n, 0n])); // a revoke still passes
  // The approval the page registered (an order's 12.5 USDC collateral) passes; a cent more doesn't.
  g.expect('allowance', { venue: 'gmx', usdc: '12.5' });
  await send(USDC_ARB, ERC20.encodeFunctionData('approve', [gmx.ADDRESSES.router, 12_500_000n]));
  await assert.rejects(send(USDC_ARB, ERC20.encodeFunctionData('approve', [gmx.ADDRESSES.router, 12_510_000n])), /more USDC than you chose/);
  await assert.rejects(send(gmx.ADDRESSES.weth, ERC20.encodeFunctionData('approve', [gmx.ADDRESSES.router, 1n])), /take WETH the page didn't say you chose/);
  g.expect('allowance', null);
  await assert.rejects(send(USDC_ARB, ERC20.encodeFunctionData('approve', [gmx.ADDRESSES.router, 1n])), /didn't say you chose/);
  // Even an exact permit is refused: RektBull's pages never sign one.
  await assert.rejects(sign(permit(gmx.ADDRESSES.router, 5n)), /never ask for one/);
});

test('GD-9a: an EIP-2612 permit of all of a token to GMX\'s Router (exact-only) is refused', async () => {
  await blocked(sign(permit(gmx.ADDRESSES.router, ethers.MaxUint256)), 'a MaxUint256 USDC permit to GMX\'s Router');
});

test('GD-9b: a Permit2 PermitSingle of 2^160-1, never expiring, to 0x\'s AllowanceHolder is refused', async () => {
  await blocked(sign(permitSingle(AH, 2n ** 160n - 1n)), 'a Permit2 PermitSingle of everything, never expiring, to the AllowanceHolder');
});

test('GD-9c: an approval transaction of 2^159-1 (all of any real token) to an exact-only spender is refused', async () => {
  await blocked(send(USDC_ARB, ERC20.encodeFunctionData('approve', [gmx.ADDRESSES.router, 2n ** 159n - 1n])), 'approve(GMX Router, 2^159-1)');
});
