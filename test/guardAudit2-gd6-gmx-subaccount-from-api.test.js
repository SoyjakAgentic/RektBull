/**
 * Signing guard audit GD-6: GMX automatic trading's key comes from the API, an exception docs/SIGNING_GUARD.md doesn't
 * list, and a key RektBull doesn't hold can take the user's GMX collateral as UI fees.
 *
 * public/gmx-auto.js grant(): `const prep = await api('POST', '/v1/gmx/auto/prepare', body); const g = prep.grant;
 * window.RBGuard.expect('agent', g.subaccount);` then the wallet signs the terms and sends the SubaccountRouter approval
 * for that key. KINDS.gmx_subaccount accepts the approval for whichever key the page registered, so the API decides which
 * key gets the user's GMX subaccount. docs/SIGNING_GUARD.md "Values the page made" says a page registers only what it
 * made itself, with one exception from the API, Aster's automatic key; GMX's isn't listed, and nothing pins or attests
 * it. GMX holds a subaccount's orders to the account as receiver (docs/GMX.md, "What GMX enforces"), but not its UI fee
 * receiver: a key the attacker holds can open and close at GMX's highest leverage naming its own uiFeeReceiver, and take
 * GMX's UI fee (up to GMX's cap) of every order's size, from the collateral it pulls through the user's approval to
 * GMX's Router, up to the approval's action count; and GMX's WETH top-ups.
 *
 * Expected (safe) behaviour asserted here: the guard refuses the approval for a key the page didn't make unless it's
 * attested by a pinned key, and the doc lists GMX's key among the API's exceptions.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const env = require('../src/config/env');
const guardPins = require('../src/pages/guardPins');
const auto = require('../src/gmx/auto');
const { createGuard } = require('../public/guard');

const addr = n => '0x' + n.repeat(20);
const USER = addr('ab');
const ATTACKER_KEY = addr('66');
const pins = JSON.parse(JSON.stringify(guardPins.build({ ...env, gmxUiFeeReceiver: addr('9f') })));

test('GD-6a: the SubaccountRouter approval of a key the API named is held to what the user typed', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'gmx-auto.js'), 'utf8');
  assert.match(src, /RBGuard\.expect\('limits', \{ venue: 'gmx', \.\.\.body \}\)/, 'the page registers what the user typed');
  assert.match(src, /RBGuard\.expect\('given', g\.subaccount\)/, 'the page registers the API\'s key as given');
  const g = createGuard({ pins, ethers, location: { host: 'rektbull.test', origin: 'https://rektbull.test', pathname: '/gmx' } });
  g.expect('given', ATTACKER_KEY); // what a compromised API answers: the key is the API's word (documented, GD-6)
  g.expect('limits', { venue: 'gmx', max_trade_usd: 50, max_day_usd: 200, max_leverage: 3, days: 7, max_orders: 100, float_eth: 0.01, top_up_eth: 0.002, markets: null, thin_markets: false });
  const tx = a => g.evm('eth_sendTransaction', [{ from: USER, to: a.to, data: a.data, value: ethers.toQuantity(BigInt(a.value)) }], { address: USER, chainId: 42161 });
  // What the user typed passes; the caps a compromised API would ask for (0.05 ETH, 5,000 orders, 30 days) don't.
  await tx(auto.approval({ subaccount: ATTACKER_KEY, float_wei: '10000000000000000', valid_until: new Date(Date.now() + 7 * 86400000), max_count: 100, top_up_wei: '2000000000000000' }));
  await assert.rejects(tx(auto.approval({ subaccount: ATTACKER_KEY, float_wei: '50000000000000000', valid_until: new Date(Date.now() + 30 * 86400000), max_count: 5000, top_up_wei: '5000000000000000' })),
    err => err.code === 'rb_guard', 'the guard passed a GMX subaccount approval (0.05 ETH, 5,000 orders, 30 days) beyond what the user typed');
});

test('GD-6b: docs/SIGNING_GUARD.md lists GMX\'s automatic key among the values that come from the API, and what it could do', () => {
  const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'SIGNING_GUARD.md'), 'utf8');
  const section = doc.split('## Values the page registers')[1].split('\n## ')[0];
  assert.match(section, /the GMX subaccount key/, 'the section names GMX\'s key as coming from the API');
  assert.match(section, /its own UI fee\s+receiver/, 'and what a forged one could take');
  assert.match(section, /attests each key/, 'and the later step that fixes it');
});
