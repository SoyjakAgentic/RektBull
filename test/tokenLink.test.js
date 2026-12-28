/**
 * Token links go to the token page only on the chains it covers (#257 review): elsewhere (Optimism, Polygon) there's no
 * page to open, so no link, and an agent's token alert opens the agent instead.
 */
const test = require('node:test');
const assert = require('node:assert');
const { tokenLink, hasPage, PAGE_CHAINS } = require('../src/services/tokenLink');
const tokenPage = require('../src/services/tokenPage');
const format = require('../src/alerts/format');

test('a token links to its page only on the chains the page covers', () => {
  assert.deepEqual(tokenPage.CHAINS, PAGE_CHAINS, 'the token page and the links name the same chains');
  assert.equal(tokenLink('base', '0xab'), '/token?chain=base&token=0xab');
  assert.equal(tokenLink('solana', 'So1ana'), '/token?chain=solana&token=So1ana');
  for (const chain of ['optimism', 'polygon', '', undefined, 'constructor', '__proto__']) {
    assert.equal(tokenLink(chain, '0xab'), null, `no link on ${chain}`);
    assert.equal(hasPage(chain), false);
  }
  assert.equal(tokenLink('base', ''), null);
});

test('a token alert on a chain with no token page opens the agent', () => {
  const alert = chain => ({ kind: 'token_watch', detail: { token: { chain, token: '0xab' } } });
  assert.deepEqual(format.links(alert('base')), [{ label: 'See the token', path: '/token?chain=base&token=0xab' }]);
  assert.deepEqual(format.links(alert('polygon')), [{ label: 'See your agents', path: '/agents#yours' }]);
  assert.deepEqual(format.links({ ...alert('optimism'), kind: 'launch_safety' }), [{ label: 'See your agents', path: '/agents#yours' }]);
});
