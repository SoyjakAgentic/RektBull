/**
 * Postgres advisory locks are one number space for the whole database: two jobs that pick the same number block each
 * other. A stream that holds its lock while it runs (pump.fun's, the meme stream's) would stop the other job for good,
 * so each lock's number is its own. The one deliberate exception: the meme budgets and the DEX budgets send with the
 * same executor key, so they share one lock and one nonce sequence.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const SHARED = { 727004: ['src/trade/dexBudgets.js', 'src/trade/memeBudgets.js'] }; // one executor key, one nonce sequence

function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(d => (d.isDirectory() ? files(path.join(dir, d.name)) : d.name.endsWith('.js') ? [path.join(dir, d.name)] : []));
}

test('each advisory lock\'s number is its own, but the budget senders\' shared one', () => {
  const root = path.join(__dirname, '..');
  const owners = new Map();
  for (const f of files(path.join(root, 'src'))) {
    const src = fs.readFileSync(f, 'utf8');
    const rel = path.relative(root, f).split(path.sep).join('/');
    const ids = [...src.matchAll(/LOCK_ID\s*=\s*(\d+)/g), ...src.matchAll(/advisory_(?:xact_)?lock\(\s*(\d+)/g)].map(m => Number(m[1]));
    for (const id of new Set(ids)) owners.set(id, [...(owners.get(id) || []), rel]);
  }
  assert.ok(owners.size >= 8, 'the locks were found');
  for (const [id, who] of owners) {
    if (who.length < 2) continue;
    assert.deepEqual(who.sort().filter(f => !(SHARED[id] || []).includes(f)), [], `lock ${id} is used by ${who.join(' and ')}`);
  }
});
