/**
 * Signing guard audit GD-15: on the admin page, RektBull's swap fee wallet may sign any message at all.
 *
 * public/guard.js evm() personal_sign: `if (location.pathname.startsWith('/admin') && pins.feeWallets.swap &&
 * lower(signer) === pins.feeWallets.swap) return;` before any check of the message. The header says messages are "only
 * RektBull's own sign-in for this site, and (on the admin page) the fee wallet's Relay claim"; in fact any text or bytes
 * pass: another site's sign-in as the fee wallet, or a Relay claim of RektBull's whole app-fee balance to another
 * recipient (Relay's claim message is an opaque 32-byte hash the admin page gets from the API, public/admin.js claim(),
 * so the API chooses which claim the fee wallet signs). RektBull's money, not users'.
 *
 * Expected (safe) behaviour asserted here: on the admin page the fee wallet signs only a Relay claim (a 32-byte hash),
 * never a text message such as another site's sign-in.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const env = require('../src/config/env');
const guardPins = require('../src/pages/guardPins');
const { createGuard } = require('../public/guard');

const FEE = '0x' + '11'.repeat(20);
const pins = JSON.parse(JSON.stringify(guardPins.build({ ...env, swapFeeWalletEvm: FEE })));
const g = createGuard({ pins, ethers, location: { host: 'rektbull.test', origin: 'https://rektbull.test', pathname: '/admin' } });
const ps = msg => g.evm('personal_sign', [msg, FEE], { address: FEE, chainId: 8453 });

test('GD-15: on /admin, the fee wallet\'s sign-in to another site is refused', async () => {
  await ps(ethers.keccak256('0x01')); // control: a 32-byte hash, as Relay's claim is
  const evil = ethers.hexlify(ethers.toUtf8Bytes(['app.other-exchange.example wants you to sign in with your Ethereum account:', ethers.getAddress(FEE), '', 'URI: https://app.other-exchange.example', 'Version: 1', 'Chain ID: 1'].join('\n')));
  await assert.rejects(ps(evil), err => err.code === 'rb_guard', 'the guard let the fee wallet sign another site\'s sign-in on the admin page');
});
