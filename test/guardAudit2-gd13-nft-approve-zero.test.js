/**
 * Signing guard audit GD-13: `approve(spender, 0)` is passed as a revoke, but on an ERC-721 it approves token #0.
 *
 * public/guard.js approval(): `if (amount === 0n) return;` for `approve(address,uint256)`, whatever the contract.
 * ERC-721's approve(to, tokenId) has the same selector (0x095ea7b3), so approve(attacker, 0) on an NFT contract lets the
 * attacker take the user's token #0 (many collections start at 0). RektBull's pages never approve an NFT.
 *
 * Expected (safe) behaviour asserted here: an approval of 0 is a revoke only for a spender RektBull's pages use or for a
 * known ERC-20 (the page's own token list), otherwise it's refused like any other approval to an unpinned spender.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const env = require('../src/config/env');
const guardPins = require('../src/pages/guardPins');
const { createGuard } = require('../public/guard');

const USER = '0x' + 'ab'.repeat(20);
const EVIL = '0x' + '66'.repeat(20);
const NFT = '0xbc4ca0eda7647a8ab7c2061c2e118a18a936f13d'; // an ERC-721 collection whose ids start at 0
const pins = JSON.parse(JSON.stringify(guardPins.build({ ...env })));
const g = createGuard({ pins, ethers, location: { host: 'rektbull.test', origin: 'https://rektbull.test', pathname: '/trade' } });
const I = new ethers.Interface(['function approve(address,uint256)']);

test('GD-13: approve(attacker, 0) on an NFT contract (approving token #0) is refused', async () => {
  await assert.rejects(g.evm('eth_sendTransaction', [{ from: USER, to: NFT, data: I.encodeFunctionData('approve', [EVIL, 0n]), value: '0x0' }], { address: USER, chainId: 1 }),
    err => err.code === 'rb_guard', 'the guard passed approve(attacker, 0) on an ERC-721 contract, which approves token #0');
});
