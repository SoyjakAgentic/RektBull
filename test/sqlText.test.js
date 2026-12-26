const test = require('node:test');
const assert = require('node:assert/strict');
const { ident, fixed } = require('../src/lib/sqlText');

test('ident: only a name on the caller\'s own list, and only a plain name', () => {
  assert.equal(ident('hl_copy_leaders', ['hl_copy_leaders', 'polymarket_copy_leaders']), 'hl_copy_leaders');
  assert.equal(ident('wallet', { evm: 'wallet', solana: 'solana_wallet' }), 'wallet', 'an object\'s values');
  assert.equal(ident('signer.schema_migrations', new Set(['signer.schema_migrations'])), 'signer.schema_migrations');
  for (const bad of ['accounts', 'hl_copy_leaders; DROP TABLE accounts', 'hl_copy_leaders --', '"hl_copy_leaders"', 'HL_COPY_LEADERS', '', null, undefined, 1, {}]) {
    assert.throws(() => ident(bad, ['hl_copy_leaders', 'accounts; x']), /not an allowed SQL name/, String(bad));
  }
  // On the list but not a plain name: still refused (a list can't let SQL through by mistake).
  assert.throws(() => ident('a; DROP TABLE b', ['a; DROP TABLE b']), /not an allowed SQL name/);
  assert.throws(() => ident('a', 'a'), /allowed list must be/, 'a string isn\'t a list');
});

test('fixed: exactly one of the caller\'s own pieces of SQL', () => {
  assert.equal(fixed('', ['', 'FOR SHARE']), '');
  assert.equal(fixed('FOR SHARE', ['', 'FOR SHARE']), 'FOR SHARE');
  for (const bad of ['FOR UPDATE', 'FOR SHARE; DELETE FROM accounts', ' FOR SHARE', null, 0]) {
    assert.throws(() => fixed(bad, ['', 'FOR SHARE']), /not one of the allowed/, String(bad));
  }
});
