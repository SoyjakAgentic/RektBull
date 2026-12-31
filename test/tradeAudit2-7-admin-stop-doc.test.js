/**
 * Trade service second audit, TS-7: the admin guide says the emergency stop sends no stop-loss or take-profit exits;
 * the budgets' exits go out under it.
 *
 * docs/ADMIN.md ("Emergency stops", "Automatic trading"): "no automatic trades or stop-loss / take-profit exits are
 * sent". That holds for the Trade Router's exits (exits.js:109) and Solana and EVM orders' fills, but the graduation
 * sniper, the BNB Chain and Base budgets and the DEX budgets run their exits before reading the stop
 * (sniper.js:755-758, memeBudgets.js:1103-1104, dexBudgets.js:1003-1004), and send each sale's resend under it
 * (sniper.js:632, memeBudgets.js:920, dexBudgets.js:835). docs/SNIPER.md:59 and :436 say so ("never exits");
 * test/sniper.test.js:279-284 sells a take-profit with the stop on. An admin who reads ADMIN.md to halt every
 * automatic sale (a mispriced feed, a bad exit rule) gets budget sales going out all the same.
 *
 * SAFE expectation: the admin guide says what the stop does to budget exits.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

test('TS-7: the admin guide\'s emergency stop matches what the budgets do under it', () => {
  const admin = fs.readFileSync(path.join(__dirname, '..', 'docs', 'ADMIN.md'), 'utf8');
  const stop = admin.slice(admin.indexOf('## Emergency stops'), admin.indexOf('## Region blocks'));
  const sniper = fs.readFileSync(path.join(__dirname, '..', 'src', 'trade', 'sniper.js'), 'utf8');
  const tick = sniper.slice(sniper.indexOf('async function tick()'), sniper.indexOf('let listener = null'));
  assert.ok(tick.indexOf('exits(cfg, execOf)') < tick.indexOf("isStopped('auto_trading')"), 'the sniper sells before it reads the stop');
  const claimsNoExits = /no automatic trades or stop-loss \/ take-profit exits are\s+sent/.test(stop);
  const namesBudgets = /budget|sniper/i.test(stop);
  assert.ok(!claimsNoExits || namesBudgets, `ADMIN.md says: "${stop.split('\n').filter(l => l.trim()).slice(1, 4).join(' ').trim()}", and names no exception for the budgets' exits`);
});
