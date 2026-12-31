/**
 * Private submission's own rules (src/trade/privateSend.js): which relays count, the Jito tip's bounds, Jito's spacing
 * and refusals. The order services' use of it is tested in memeOrders.test.js and solanaOrders.test.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const env = require('../src/config/env');
const cache = require('../src/lib/cache');
const ps = require('../src/trade/privateSend');

test('private submission: relays, the Jito tip, regions and refusals, Helius Sender', async t => {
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
  // Ethereum too, by default (the checks audit's contract reviewer: its public mempool is watched): Flashbots Protect
  // sharing only the hash, and MEV Blocker's full-privacy endpoint. None on Base, Arbitrum or Robinhood Chain.
  const ETH = ['https://rpc.flashbots.net?hint=hash', 'https://rpc.mevblocker.io/fullprivacy'];
  assert.deepEqual(defaults({ KMS_MEME_EXECUTOR_KEY_VERSION: 'projects/p/k/1' }), [{ bsc: ['https://rpc.48.club', 'https://bsc.blockrazor.xyz/fullprivacy'], ethereum: ETH }, '']);
  assert.deepEqual(defaults({ NODE_ENV: 'production' })[0].ethereum, ETH);
  assert.equal(['base', 'arbitrum', 'robinhood'].some(c => defaults({ NODE_ENV: 'production' })[0][c]), false);
  assert.deepEqual(defaults({})[0], {}, 'none in development and tests');
  assert.deepEqual(ETH.map(ps.relayName), ['Flashbots Protect', 'MEV Blocker']);
  // Sent the usual way only after five blocks on Ethereum, 12 seconds elsewhere.
  assert.equal(ps.graceMs('ethereum'), env.privateSendGraceMsEthereum);
  assert.equal(env.privateSendGraceMsEthereum >= 60_000, true);
  assert.equal(ps.graceMs('bsc'), env.privateSendGraceMs);
  assert.equal(ps.graceMs(), env.privateSendGraceMs);
  // Ethereum's longer grace is for a relay holding it: a trade sent only the usual way waits the usual grace (#238 review).
  assert.equal(ps.graceMs('ethereum', 'private'), env.privateSendGraceMsEthereum);
  assert.equal(ps.graceMs('ethereum', 'public'), env.privateSendGraceMs);
  assert.equal(defaults({ KMS_MEME_BUDGET_EXECUTOR_KEY_VERSION: 'projects/p/k/1' })[0].bsc.length, 2, 'the budgets\' executor key too (Meme and DEX Budgets)');
  const regions = ['ny', 'slc', 'london', 'dublin', 'amsterdam', 'frankfurt', 'tokyo', 'singapore'].map(r => `https://${r}.mainnet.block-engine.jito.wtf`);
  assert.deepEqual(defaults({ KMS_SOLANA_EXECUTOR_KEY_VERSION: 'projects/p/k/1' }), [{}, regions.join(',')], 'Jito\'s 8 regions, nearest us-central1 first');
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

  // Jito: one send a second per block engine (its limit is one a second from an address in each region). Sends at the
  // same moment take different regions; with every region used in the last second, none waits: { ok: false } at once.
  env.solanaJitoUrl = 'https://ny.mainnet.block-engine.jito.wtf/, https://slc.mainnet.block-engine.jito.wtf, http://insecure.example';
  assert.deepEqual(ps.jitoUrls(), ['https://ny.mainnet.block-engine.jito.wtf', 'https://slc.mainnet.block-engine.jito.wtf'], 'https only');
  assert.equal(ps.jitoOn(), true);
  const at = [];
  ps._setTransport(async (url, body) => { at.push({ url, t: Date.now(), body }); return { result: 'sig' }; });
  const t0 = Date.now();
  const three = await Promise.all([ps.sendJito('AQ=='), ps.sendJito('Ag=='), ps.sendJito('Aw==')]);
  assert.deepEqual(three.map(r => r.ok), [true, true, false], 'two regions, two sends; the third isn\'t held a second');
  assert.deepEqual(three.map(r => r.region), ['ny.mainnet.block-engine.jito.wtf', 'slc.mainnet.block-engine.jito.wtf', undefined]);
  assert.match(three[2].error, /used in the last second/);
  assert.ok(Date.now() - t0 < 300, 'nothing waited on Jito');
  assert.equal(at[0].url, 'https://ny.mainnet.block-engine.jito.wtf/api/v1/transactions?bundleOnly=true');
  assert.deepEqual(at[0].body.params, ['AQ==', { encoding: 'base64' }]);
  // A region free within 300 ms is waited for; one that says it's rate limited is passed over for the next free one.
  ps._resetSpacing();
  env.solanaJitoUrl = 'https://ny.mainnet.block-engine.jito.wtf,https://slc.mainnet.block-engine.jito.wtf';
  at.length = 0;
  ps._setTransport(async (url, body) => { at.push({ url, body }); return url.includes('//ny.') ? { error: { message: 'Network congested. Endpoint is globally rate limited.' } } : { result: 'sig' }; });
  assert.deepEqual(await ps.sendJito('AQ=='), { ok: true, region: 'slc.mainnet.block-engine.jito.wtf' });
  assert.deepEqual(at.map(a => new URL(a.url).hostname), ['ny.mainnet.block-engine.jito.wtf', 'slc.mainnet.block-engine.jito.wtf']);
  // Any other refusal isn't tried elsewhere: reported, not thrown.
  ps._resetSpacing();
  ps._setTransport(async () => ({ error: { message: 'bundle contains an expired blockhash' } }));
  assert.deepEqual(await ps.sendJito('AQ=='), { ok: false, error: 'bundle contains an expired blockhash' });

  // Helius Sender: off until HELIUS_SENDER_URL is set (https only); always its staked-only route with MEV Protect.
  env.heliusSenderUrl = '';
  assert.equal(ps.senderOn(), false);
  assert.equal(ps.leastPriorityPrice(), 0);
  env.heliusSenderUrl = 'http://beta.helius-rpc.com/fast?api-key=k';
  assert.equal(ps.senderOn(), false, 'never plain http (the key is in the URL)');
  env.heliusSenderUrl = 'https://beta.helius-rpc.com/fast?api-key=k';
  assert.equal(ps.senderOn(), true);
  assert.equal(ps.leastPriorityPrice(), 1, 'Sender refuses a transaction with no compute-unit price');
  env.solanaSenderTipLamports = 1000;
  const st = ps.senderTip();
  assert.ok(ps.SENDER_TIP_ACCOUNTS.includes(st.account));
  assert.equal(st.lamports, ps.SENDER_MIN_TIP, 'never under Sender\'s minimum on its staked-only route');
  env.solanaSenderTipLamports = 8000;
  const toSender = [];
  ps._setTransport(async (url, body) => { toSender.push({ url, body }); return { result: 'sig' }; });
  assert.deepEqual(await ps.sendSender('AQ=='), { ok: true });
  const su = new URL(toSender[0].url);
  assert.deepEqual([su.hostname, su.searchParams.get('api-key'), su.searchParams.get('swqos_only'), su.searchParams.get('mev-protect')], ['beta.helius-rpc.com', 'k', 'true', 'true']);
  assert.deepEqual(toSender[0].body.params, ['AQ==', { encoding: 'base64', skipPreflight: true, maxRetries: 0 }]);
  ps._setTransport(async () => { throw Object.assign(new Error('x'), { response: { status: 429 } }); });
  assert.deepEqual(await ps.sendSender('AQ=='), { ok: false, error: 'HTTP 429' });
  // No answer at all (a timeout, a dropped connection): it may have taken it (#207 review). A connection that never
  // opened didn't.
  ps._setTransport(async () => { throw Object.assign(new Error('timeout of 5000ms exceeded'), { code: 'ECONNABORTED' }); });
  assert.deepEqual(await ps.sendSender('AQ=='), { ok: false, error: 'timeout of 5000ms exceeded', unsure: true });
  ps._setTransport(async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); });
  assert.deepEqual(await ps.sendSender('AQ=='), { ok: false, error: 'connect ECONNREFUSED' });
  // A refusal in Sender's reply counts as an error (the Services screen), with its URL and key taken out.
  const usage = require('../src/providers/usage');
  const realTrack = usage.track;
  const counted = [];
  usage.track = async (provider, fn) => { try { const out = await fn(); counted.push([provider, null]); return out; } catch (err) { counted.push([provider, err.message]); throw err; } };
  env.heliusSenderUrl = 'https://beta.helius-rpc.com/fast?api-key=secret-key-123';
  ps._setTransport(async () => ({ error: { message: 'refused at https://beta.helius-rpc.com/fast?api-key=secret-key-123 (key secret-key-123, api-key=other)' } }));
  const refusal = await ps.sendSender('AQ==');
  usage.track = realTrack;
  assert.equal(refusal.ok, false);
  assert.deepEqual(counted.map(c => c[0]), ['helius-sender']);
  for (const text of [refusal.error, counted[0][1]]) {
    assert.ok(text && !/secret-key-123|other|helius-rpc/.test(text), `no key or URL: ${text}`);
    assert.match(text, /^refused at /);
  }
  env.heliusSenderUrl = 'https://beta.helius-rpc.com/fast?api-key=k';

  // The tips a fill carries: Jito's (urgent: the 75th percentile) and Sender's, each to an account named in it.
  ps._resetSpacing();
  // A block engine naming another tip account changes nothing: the executor tips only Jito's pinned eight (TS-6).
  ps._setTransport(async (url, body) => (body?.method === 'getTipAccounts' ? { result: ['9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'] } : { result: 'sig' }),
    async () => [{ landed_tips_50th_percentile: 0.0000016, landed_tips_75th_percentile: 0.0000051 }]);
  fresh();
  const tips = await ps.solanaTips(true);
  assert.deepEqual(tips.map(x => [x.route, x.lamports]), [['jito', 5100], ['sender', 8000]]);
  assert.ok(ps.JITO_TIP_ACCOUNTS.includes(tips[0].account), tips[0].account);
  assert.deepEqual([ps.viaOf(tips), ps.viaOf([tips[1]]), ps.viaOf([])], ['jito+sender', 'sender', 'public']);
  // Both at once, the same transaction; either taking it is enough.
  const both = [];
  ps._setTransport(async (url, body) => { both.push(new URL(url).hostname); return url.includes('helius') ? { error: { message: 'Too many requests' } } : { result: 'sig' }; });
  assert.deepEqual(await ps.sendSolana('AQ==', tips), { accepted: ['jito'], unsure: [] });
  assert.deepEqual(both.sort(), ['beta.helius-rpc.com', 'ny.mainnet.block-engine.jito.wtf']);
  ps._resetSpacing();
  ps._setTransport(async () => ({ error: { message: 'no' } }));
  assert.deepEqual(await ps.sendSolana('AQ==', tips), { accepted: [], unsure: [] }, 'none: the caller sends it the usual way');
  // Jito answered no; Sender didn't answer: it may hold it.
  ps._resetSpacing();
  ps._setTransport(async url => { if (url.includes('helius')) throw new Error('socket hang up'); return { error: { message: 'no' } }; });
  assert.deepEqual(await ps.sendSolana('AQ==', tips), { accepted: [], unsure: ['sender'] });
  // Jito's limit reached on RektBull's side (nothing sent): a definite no.
  const usageMod = require('../src/providers/usage');
  const realTrack2 = usageMod.track;
  usageMod.track = async provider => { throw Object.assign(new Error(`${provider} is switched off`), { isProviderLimit: true }); };
  try { assert.deepEqual(await ps.sendJito('AQ=='), { ok: false, error: 'jito is switched off' }); } finally { usageMod.track = realTrack2; }
  // Jito's tip floor unreadable: its minimum tip, still to a pinned account, and Sender's.
  ps._setTransport(async () => ({ result: [] }), async () => { throw new Error('down'); }); fresh();
  const without = await ps.solanaTips(false);
  assert.deepEqual(without.map(x => x.route), ['jito', 'sender']);
  assert.ok(ps.JITO_TIP_ACCOUNTS.includes(without[0].account));
  env.heliusSenderUrl = '';

  // Tip accounts: Jito's pinned eight, nothing read from a block engine (TS-6).
  assert.deepEqual(await ps.tipAccounts(), ps.JITO_TIP_ACCOUNTS);
});

test('a budget no-op\'s fee ceiling: the defaults, a setting, and a bad one never throws (OPEN_ITEMS 13)', () => {
  const key = 'NOOP_MAX_FEE_GWEI_BASE', was = process.env[key];
  try {
    delete process.env[key];
    assert.equal(ps.noOpCeiling('base'), 2_000_000_000n, 'Base: 2 gwei by default');
    assert.equal(ps.noOpCeiling('ethereum'), 60_000_000_000n);
    assert.equal(ps.noOpCeiling('nowhere'), 0n, 'no default: no ceiling, nothing re-priced');
    process.env[key] = '0.5';
    assert.equal(ps.noOpCeiling('base'), 500_000_000n, 'a setting in gwei');
    for (const bad of ['Infinity', '1e300', 'abc', '-1']) {
      process.env[key] = bad;
      assert.equal(ps.noOpCeiling('base'), 0n, `${bad}: no ceiling, not a throw that stops the trade pass`);
    }
  } finally { if (was === undefined) delete process.env[key]; else process.env[key] = was; }
});
