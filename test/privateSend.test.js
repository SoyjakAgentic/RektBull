/**
 * Private submission's own rules (src/trade/privateSend.js): which relays count, the Jito tip's bounds, Jito's spacing
 * and refusals. The order services' use of it is tested in memeOrders.test.js and solanaOrders.test.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const env = require('../src/config/env');
const cache = require('../src/lib/cache');
const ps = require('../src/trade/privateSend');

test('private submission: relays, the Jito tip, spacing and refusals', async t => {
  const saved = { ...env };
  t.after(() => { Object.assign(env, saved); ps._setTransport(async () => { throw new Error('no network in tests'); }, async () => { throw new Error('no network in tests'); }); });

  // Off unless set, outside production; only https relays count.
  assert.deepEqual(saved.memePrivateSend, {});
  assert.equal(saved.solanaJitoUrl, '');
  // On by default wherever real fills can be sent: production, or that chain's KMS executor key (a local Compose run).
  const defaults = extra => JSON.parse(require('child_process').execFileSync(process.execPath, ['-e',
    "const e = require('./src/config/env'); process.stdout.write(JSON.stringify([e.memePrivateSend, e.solanaJitoUrl]))"],
  { cwd: require('path').join(__dirname, '..'), env: { PATH: process.env.PATH, NODE_ENV: 'development', ...extra } }));
  assert.deepEqual(defaults({}), [{}, '']);
  // An RPC that can't be reached isn't a refusal; the node's own reply is (ethers makes both).
  const { ethers } = require('ethers');
  const rpc = new ethers.JsonRpcProvider('http://127.0.0.1:1', 1, { staticNetwork: true });
  const replied = message => rpc.getRpcError({ method: 'eth_sendRawTransaction', params: ['0x00'], id: 1, jsonrpc: '2.0' }, { id: 1, jsonrpc: '2.0', error: { code: -32000, message } });
  assert.equal(ps.unreachable(replied('insufficient funds for gas * price + value')), false, 'a refusal');
  assert.equal(ps.unreachable(replied('already known')), false);
  assert.equal(ps.unreachable(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED' })), true);
  assert.equal(ps.unreachable(ethers.makeError('request timeout', 'TIMEOUT')), true);
  assert.equal(ps.unreachable(ethers.makeError('bad response (503)', 'SERVER_ERROR')), true);
  assert.equal(ps.unreachable(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })), true);
  assert.equal(ps.unreachable(new Error('insufficient funds for gas')), false, 'a bare error is a refusal');
  rpc.destroy();
  assert.equal(defaults({ NODE_ENV: 'production' })[0].bsc.length, 2);
  assert.deepEqual(defaults({ KMS_MEME_EXECUTOR_KEY_VERSION: 'projects/p/k/1' }), [{ bsc: ['https://rpc.48.club', 'https://bsc.blockrazor.xyz/fullprivacy'] }, '']);
  assert.equal(defaults({ KMS_MEME_BUDGET_EXECUTOR_KEY_VERSION: 'projects/p/k/1' })[0].bsc.length, 2, 'the budgets\' executor key too (Meme and DEX Budgets)');
  assert.deepEqual(defaults({ KMS_SOLANA_EXECUTOR_KEY_VERSION: 'projects/p/k/1' }), [{}, 'https://mainnet.block-engine.jito.wtf']);
  assert.deepEqual(defaults({ KMS_SOLANA_EXECUTOR_KEY_VERSION: 'projects/p/k/1', SOLANA_JITO_URL: 'off', MEME_PRIVATE_SEND: '{}' }), [{}, '']);
  env.memePrivateSend = { bsc: ['https://rpc.48.club', 'http://insecure.example', 'https://bsc.blockrazor.xyz/fullprivacy'] };
  assert.deepEqual(ps.relays('bsc'), ['https://rpc.48.club', 'https://bsc.blockrazor.xyz/fullprivacy']);
  assert.deepEqual(ps.relays('base'), []);
  assert.deepEqual(['https://rpc.48.club', 'https://bsc.blockrazor.xyz/fullprivacy', 'https://other.example/x'].map(ps.relayName), ['48 Club', 'BlockRazor', 'other.example']);

  // An EVM relay that already has it accepted it; one that's down or refuses is reported, not thrown.
  ps._setTransport(async url => {
    if (url.includes('48')) return { error: { message: 'already known' } };
    throw Object.assign(new Error('down'), { response: { status: 503 } });
  });
  // (A 5xx may have reached it: unsure.)
  assert.deepEqual(await ps.sendEvm('bsc', '0x02'), { accepted: ['48 Club'], refused: [{ relay: 'BlockRazor', error: 'HTTP 503' }], unsure: true });
  // A plain refusal (a JSON-RPC error, an HTTP 4xx) is sure; a timeout or a lost connection isn't.
  ps._setTransport(async url => {
    if (url.includes('48')) return { error: { message: 'nonce too low' } };
    throw Object.assign(new Error('bad request'), { response: { status: 400 } });
  });
  assert.deepEqual(await ps.sendEvm('bsc', '0x02'), { accepted: [], refused: [{ relay: '48 Club', error: 'nonce too low' }, { relay: 'BlockRazor', error: 'HTTP 400' }], unsure: false });
  ps._setTransport(async url => {
    if (url.includes('48')) return { error: { message: 'refused' } };
    throw Object.assign(new Error('timeout of 5000ms exceeded'), { code: 'ECONNABORTED', request: {} });
  });
  assert.equal((await ps.sendEvm('bsc', '0x02')).unsure, true, 'a relay that timed out may hold it');

  // The tip: Jito's tip floor in SOL, the 75th percentile when urgent, at least 1,000 lamports, at most the cap.
  env.solanaJitoTipMaxLamports = 200_000;
  let floor = { landed_tips_50th_percentile: 0.000004, landed_tips_75th_percentile: 0.0009 };
  ps._setTransport(async () => ({}), async () => [floor]);
  const fresh = () => cache._memory.clear();
  fresh();
  assert.equal(await ps.tipLamports(false), 4000);
  assert.equal(await ps.tipLamports(true), 200_000, 'never more than SOLANA_JITO_TIP_MAX_LAMPORTS');
  floor = { landed_tips_50th_percentile: 1e-7 }; fresh();
  assert.equal(await ps.tipLamports(false), ps.JITO_MIN_TIP, 'never under Jito\'s minimum');
  ps._setTransport(async () => ({}), async () => { throw new Error('down'); }); fresh();
  assert.equal(await ps.tipLamports(true), ps.JITO_MIN_TIP, 'unreadable: the minimum');

  // Jito: sends a second apart (its limit is one a second from an address); a refusal is reported, not thrown.
  env.solanaJitoUrl = 'https://mainnet.block-engine.jito.wtf/';
  assert.equal(ps.jitoOn(), true);
  const at = [];
  ps._setTransport(async (url, body) => { at.push({ url, t: Date.now(), body }); return at.length === 1 ? { result: 'sig' } : { error: { message: 'rate limited' } }; });
  assert.deepEqual(await ps.sendJito('AQ=='), { ok: true });
  assert.deepEqual(await ps.sendJito('AQ=='), { ok: false, error: 'rate limited' });
  assert.ok(at[1].t - at[0].t >= 1000, 'spaced a second apart');
  assert.equal(at[0].url, 'https://mainnet.block-engine.jito.wtf/api/v1/transactions?bundleOnly=true');
  assert.deepEqual(at[0].body.params, ['AQ==', { encoding: 'base64' }]);

  // Tip accounts: only real-looking addresses; none is an error the order service turns into a plain send.
  ps._setTransport(async () => ({ result: ['not an address'] })); fresh();
  await assert.rejects(ps.tipAccounts(), /no tip accounts/);
});
