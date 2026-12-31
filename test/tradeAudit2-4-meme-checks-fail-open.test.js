/**
 * Trade service second audit, TS-4: a BNB Chain or Base budget buys a coin whose token check didn't run in full.
 *
 * memeBudgets.checkCoin (src/trade/memeBudgets.js:410-438), the only check before a snipe or copy buy on
 * RektBullMemeBudgets (that contract takes no checker signature), refuses a coin only when the token scan says
 * `incomplete`. On EVM the scan sets that only when 0x's sell-back probe AND GoPlus both failed
 * (tokenRisk.scanEvm, tokenRisk.js:473). So with GoPlus refusing (its free plan's rate limit), or the explorer or the
 * RPC's ownership read failing, the coin passes and is recorded as "verdict low, no critical or high risk", with no
 * word of what didn't run. The checks service fixed the same gap for DEX budgets (CK2-2: MUST_RUN in
 * src/checks/service.js:62-82 refuses when GoPlus, the explorer, the RPC's ownership read or 0x's probe didn't run);
 * docs/SNIPER.md:26 says "A check that couldn't run fails the coin", and CLAUDE.md that a check that couldn't run says why.
 *
 * SAFE expectation: a coin whose GoPlus check couldn't run doesn't pass, and the check says it couldn't run.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

test('TS-4: a four.meme coin whose GoPlus check couldn\'t run doesn\'t pass the budget\'s checks', async t => {
  require('../src/config/env').databaseUrl = '';
  const budgets = require('../src/trade/memeBudgets');
  const lp = require('../src/services/launchpads');
  const dd = require('../src/services/dueDiligence');
  const launches = require('../src/services/launches');
  const ahead = require('../src/checks/ahead');
  const orig = { identify: lp.identify, quick: dd.quickCheck, forTrade: launches.forTrade, symbolOf: ahead.symbolOf };
  t.after(() => { lp.identify = orig.identify; dd.quickCheck = orig.quick; launches.forTrade = orig.forTrade; ahead.symbolOf = orig.symbolOf; });
  const COIN = '0x' + '4f'.repeat(20);
  lp.identify = async () => ({ launchpad: 'fourmeme', name: 'four.meme', quote: 'bnb', state: 'curve', source: 'four.meme (stand-in)' });
  // What quickCheck returns when 0x's probe ran (nothing wrong) but GoPlus refused: no `incomplete` (scanEvm sets it only
  // when both failed), the gap only in not_checked.
  dd.quickCheck = async () => ({ chain: 'bsc', token: COIN, verdict: 'low', flags: [], not_checked: [{ check: 'goplus', reason: 'GoPlus: 429 too many requests' }] });
  launches.forTrade = async () => ({ young: false, risk: 'ok', detail: 'no bundle found (stand-in)' });
  ahead.symbolOf = async () => 'MEME';

  const r = await budgets.checkCoin('bsc', COIN, { ok: true });
  const risk = r.checks.find(c => c.check === 'token_risk');
  assert.equal(r.passed, false, `the coin passed with GoPlus unchecked; its token check reads: ${JSON.stringify(risk)}`);
  assert.match(risk?.detail || '', /GoPlus|couldn't run/, 'the check says what couldn\'t run');
});

// The same on Solana (the sniper's checkCoin, which the checks service also runs for Solana DEX budgets): the scan's
// concentration check (the ten largest accounts, a high risk over 80%) needs getTokenLargestAccounts, a call free RPC
// plans often refuse; when it fails the scan isn't `incomplete` (only the mint and Jupiter's probe count,
// tokenRisk.js:552), so the coin passes as "verdict low".
test('TS-4 (Solana): a coin whose holder concentration couldn\'t be read doesn\'t pass the sniper\'s checks', async t => {
  require('../src/config/env').databaseUrl = '';
  const sniper = require('../src/trade/sniper');
  const dd = require('../src/services/dueDiligence');
  const launches = require('../src/services/launches');
  const sl = require('../src/services/solanaLaunches');
  const ahead = require('../src/checks/ahead');
  const orig = { quick: dd.quickCheck, forTrade: launches.forTrade, mf: sl.mintFlags, symbolOf: ahead.symbolOf };
  t.after(() => { dd.quickCheck = orig.quick; launches.forTrade = orig.forTrade; sl.mintFlags = orig.mf; ahead.symbolOf = orig.symbolOf; });
  const MINT = 'Cx3BiUwpVNYTN8QWFQXSBqHG2yKzYWg2PczbvYeDpump';
  dd.quickCheck = async () => ({ chain: 'solana', token: MINT, verdict: 'low', flags: [], not_checked: [{ check: 'holders', reason: 'Solana RPC: 429 Too Many Requests' }] });
  launches.forTrade = async () => ({ young: false, risk: 'ok', detail: 'no bundled launch found (stand-in)' });
  sl.mintFlags = async mints => Object.fromEntries(mints.map(m => [m, { flags: [{ level: 'ok', text: 'No mint or freeze authority left', source: 'Solana RPC (the mint)' }] }]));
  ahead.symbolOf = async () => 'MEME';
  const r = await sniper.checkCoin(MINT);
  const risk = r.checks.find(c => c.check === 'token_risk');
  assert.equal(r.passed, false, `the coin passed with its holders unread; its token check reads: ${JSON.stringify(risk)}`);
});
