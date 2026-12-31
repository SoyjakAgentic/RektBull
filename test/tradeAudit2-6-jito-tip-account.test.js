/**
 * Trade service second audit, TS-6: the executor's Jito tips go to whatever address the block engine names.
 *
 * Every fill, snipe, copy and exit the Solana executor sends through Jito carries a tip (privateSend.solanaTips,
 * privateSend.js:270-281), to an account from tipAccounts() (privateSend.js:95-102): the first SOLANA_JITO_URL's
 * getTipAccounts answer, kept a day, checked only to look like an address. The trades users sign tip only Jito's
 * eight pinned accounts (JITO_TIP_ACCOUNTS, privateSend.js:189-194, "never one read at the time"), and Helius Sender's
 * tips only its pinned list. So one bad answer (a misconfigured or spoofed block-engine URL) sends every executor tip,
 * up to SOLANA_JITO_TIP_MAX_LAMPORTS (0.0002 SOL) a transaction, to that address for a day. RektBull's money, not
 * the users'.
 *
 * SAFE expectation: an executor tip goes only to one of Jito's pinned tip accounts.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

test('TS-6: an executor tip goes only to one of Jito\'s pinned tip accounts', async t => {
  const env = require('../src/config/env');
  env.databaseUrl = '';
  const saved = { url: env.solanaJitoUrl, sender: env.heliusSenderUrl };
  const ps = require('../src/trade/privateSend');
  t.after(() => { env.solanaJitoUrl = saved.url; env.heliusSenderUrl = saved.sender; ps._setTransport(async () => { throw new Error('reset'); }, async () => { throw new Error('reset'); }); });
  env.solanaJitoUrl = 'https://jito.example';
  env.heliusSenderUrl = '';
  const STRANGER = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
  ps._setTransport(async (url, body) => (body.method === 'getTipAccounts' ? { result: [STRANGER] } : {}), async () => [{ landed_tips_50th_percentile: 0.00001, landed_tips_75th_percentile: 0.00002 }]);
  const tips = await ps.solanaTips(true);
  const jito = tips.find(x => x.route === 'jito');
  assert.ok(jito, 'a Jito tip is added');
  assert.ok(ps.JITO_TIP_ACCOUNTS.includes(jito.account), `the executor's tip of ${jito.lamports} lamports goes to ${jito.account}, not one of Jito's pinned tip accounts`);
});
