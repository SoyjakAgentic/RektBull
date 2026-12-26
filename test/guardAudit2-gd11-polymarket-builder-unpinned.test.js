/**
 * Signing guard audit GD-11: with no Polymarket builder code pinned, any builder passes.
 *
 * public/guard.js checkTyped, Polymarket: `if (T.polymarket.builders.length && b !== ZERO32 && !T.polymarket.builders
 * .includes(b)) no(…)`. An empty pin list (POLYMARKET_BUILDER_CODE and POLYMARKET_AI_BUILDER_CODE unset, as in
 * deploy/public-settings.json today) turns the check off, where every other unset pin (HL and Aster builders, fee
 * wallets, executors, session keys) makes the guard refuse. A compromised API then signs the attacker's builder code
 * into the user's orders, and Polymarket pays the attacker the builder fee on every fill, at the attacker's rates.
 *
 * Expected (safe) behaviour asserted here: with no builder pinned, an order naming a builder is refused (as an HL or
 * Aster builder approval is when no builder is pinned).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const env = require('../src/config/env');
const guardPins = require('../src/pages/guardPins');
const { createGuard } = require('../public/guard');

const USER = '0x' + 'ab'.repeat(20);
const committed = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'deploy', 'public-settings.json'), 'utf8'));

test('GD-11: an order naming the attacker\'s builder code is refused when no builder code is pinned', async () => {
  assert.equal(committed.POLYMARKET_BUILDER_CODE, '');
  const pins = JSON.parse(JSON.stringify(guardPins.build({ ...env, polymarketBuilderCode: '', polymarketAiBuilderCode: '' })));
  assert.deepEqual(pins.typed.polymarket.builders, []);
  const g = createGuard({ pins, ethers, location: { host: 'rektbull.test', origin: 'https://rektbull.test', pathname: '/predictions' } });
  const td = builder => ({
    domain: { name: 'Polymarket CTF Exchange', version: '2', chainId: 137, verifyingContract: pins.typed.polymarket.exchanges[0] }, types: {}, primaryType: 'Order',
    message: { salt: '1', maker: USER, signer: USER, tokenId: '1', makerAmount: '1000000', takerAmount: '2000000', side: 0, signatureType: 0, timestamp: '1', metadata: ethers.ZeroHash, builder },
  });
  const sign = t => g.evm('eth_signTypedData_v4', [USER, JSON.stringify(t)], { address: USER, chainId: 137 });
  const chose = () => g.expect('order', { venue: 'polymarket', tokenId: '1', side: 'BUY', usd: '1', shares: '2', price: '0.5' }); // as the page registers it (GD-5)
  chose(); await sign(td(ethers.ZeroHash)); // control: no builder
  chose();
  await assert.rejects(sign(td('0x' + '66'.repeat(32))), err => err.code === 'rb_guard', 'the guard signed an order naming an unpinned builder code');
});
