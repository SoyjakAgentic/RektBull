/**
 * Home: what a pasted address is (with stand-in chains that answer the way
 * real contracts do), and through the API with its daily limit.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { JWT_SECRET: 'test', NEW_WALLET_CHECK_CHAINS: '', ...(DB ? { DATABASE_URL: DB } : {}) });
const home = require('../src/services/home');
const rpc = require('../src/providers/rpc');
const explorer = require('../src/providers/explorer');
const cache = require('../src/lib/cache');

/* A stand-in chain: eth_getCode and Multicall3's aggregate3, answered from a table of contracts. */
const MC = new ethers.Interface(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)']);
const PROBE = new ethers.Interface([
  'function name() view returns (string)', 'function symbol() view returns (string)', 'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)', 'function supportsInterface(bytes4) view returns (bool)',
  'function votingDelay() view returns (uint256)', 'function votingPeriod() view returns (uint256)', 'function proposalThreshold() view returns (uint256)',
  'function getThreshold() view returns (uint256)', 'function getOwners() view returns (address[])',
]);
const A = n => '0x' + n.repeat(40);
const CONTRACTS = {
  [A('1')]: { code: '0x6080', fns: { name: ['Test Dollar'], symbol: ['TUSD'], decimals: [6], totalSupply: [1_000_000_000n] } },
  [A('2')]: { code: '0x6080', fns: { name: ['Test Governor'], votingDelay: [1n], votingPeriod: [50n], proposalThreshold: [0n] } },
  [A('3')]: { code: '0x6080', fns: { getThreshold: [2n], getOwners: [[A('a'), A('b'), A('c')]] } },
  [A('4')]: { code: '0x6080', fns: { name: ['Test Apes'], symbol: ['TAPE'], supportsInterface: [true], totalSupply: [100n] } },
  [A('5')]: { code: '0x6080', fns: {} },
  [A('6')]: { code: '0xef0100' + '7'.repeat(40), fns: {} },
};
let unreadable = new Set();
rpc.evmRpc = async (chain, method, params) => {
  if (unreadable.has(chain)) throw new Error('every endpoint failed');
  if (method === 'eth_getCode') return (chain === 'base' || params[0] === A('6') ? CONTRACTS[params[0]]?.code : null) || '0x';
  if (method === 'eth_call') {
    const [calls] = MC.decodeFunctionData('aggregate3', params[0].data);
    return MC.encodeFunctionResult('aggregate3', [calls.map(({ target, callData }) => {
      const k = CONTRACTS[target.toLowerCase()];
      const f = PROBE.parseTransaction({ data: callData });
      const out = k?.fns[f.name];
      if (f.name === 'supportsInterface' && out && f.args[0] !== '0x80ac58cd') return [true, PROBE.encodeFunctionResult(f.name, [false])];
      return out ? [true, PROBE.encodeFunctionResult(f.name, out)] : [false, '0x'];
    })]);
  }
  throw new Error('unexpected ' + method);
};
explorer.explorerGet = async () => ({ result: [{ ContractName: 'TestRouter', SourceCode: 'x', ABI: '[]' }] });
const forget = async () => {
  cache._memory.clear();
  if (DB) await require('../src/config/db').query("DELETE FROM cache WHERE key LIKE 'home:%'").catch(() => {});
};
const look = async q => { await forget(); return home.identify(home.parseQuery({ query: q })); };

test('parseQuery: addresses only, and why anything else is refused', () => {
  assert.deepEqual(home.parseQuery({ query: ' 0x' + 'AB'.repeat(20) + ' ' }), { kind: 'evm', address: '0x' + 'ab'.repeat(20) });
  assert.equal(home.parseQuery({ query: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }).kind, 'solana');
  assert.match(home.parseQuery({ query: '0x' + 'a'.repeat(64) }).error, /transaction hash/);
  assert.match(home.parseQuery({ query: 'vitalik.eth' }).error, /paste the address/);
  assert.match(home.parseQuery({ query: 'hello' }).error, /isn't an address/);
  assert.match(home.parseQuery({}).error, /Paste an address/);
});

test('identify: a token, a governor, a Safe, an NFT collection, a contract, a wallet', async () => {
  let r = await look(A('1'));
  assert.equal(r.kind, 'token');
  assert.equal(r.summary, 'A token on Base');
  assert.deepEqual(r.chains, [{ chain: 'base', kind: 'token', name: 'Test Dollar', symbol: 'TUSD', decimals: 6, total_supply: '1000.0' }]);
  assert.equal(r.next[0].href, `/safety?chain=base&token=${A('1')}`);
  assert.match(r.source, /RPC/);

  r = await look(A('2'));
  assert.equal(r.kind, 'governor');
  assert.deepEqual(r.next, [], 'a governor is a contract: no desk of its own');

  r = await look(A('3'));
  assert.equal(r.kind, 'wallet', 'a Safe is checked like a wallet');
  assert.equal(r.summary, 'A Safe (a multi-signature wallet) on Base');
  assert.equal(r.chains[0].note, 'a Safe that needs 2 of 3 owners to sign');

  r = await look(A('4'));
  assert.deepEqual([r.kind, r.chains[0].standard, r.chains[0].name], ['nft', 'ERC-721', 'Test Apes']);

  r = await look(A('5'));
  assert.deepEqual([r.kind, r.chains[0].name], ['contract', 'TestRouter']);

  r = await look(A('6'));
  assert.equal(r.kind, 'wallet');
  assert.match(r.chains[0].note, /EIP-7702/);

  r = await look(A('9'));
  assert.equal(r.kind, 'wallet');
  assert.match(r.summary, /^A wallet: there's no contract at this address on Ethereum, Base/);
  assert.deepEqual(r.next.map(n => n.href), [`/portfolio?wallet=${A('9')}`, `/find?wallet=${A('9')}`]);
});

test('identify: a chain that can\'t be read is named, never assumed empty', async () => {
  unreadable = new Set(['polygon']);
  const r = await look(A('9'));
  assert.deepEqual(r.not_read.map(n => n.chain), ['polygon']);
  assert.match(r.note, /Not read: Polygon/);
  assert.ok(!r.checked.includes('polygon'));
  unreadable = new Set(['ethereum', 'base', 'arbitrum', 'optimism', 'polygon', 'bsc']);
  await assert.rejects(look(A('9')), e => e instanceof home.HomeRefused && e.status === 503 && /No chain could be read/.test(e.message));
  unreadable = new Set();
});

test('API: lookup, free with a daily limit', { skip: !DB && 'set TEST_DATABASE_URL' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const server = require('../src/app').createApp().listen(0);
  t.after(async () => { server.close(); await db.getPool().end(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body) => { const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };

  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Paste an address/);

  await forget();
  let r = await post('/v1/lookup', { query: A('1') });
  assert.equal(r.status, 200);
  assert.equal(r.body.kind, 'token');
  assert.equal((await post('/v1/lookup', { query: 'nope' })).status, 400);

  const limit = require('../src/payments/freeLimits').FREE_LIMITS.home_lookup.anonymous;
  for (let i = 1; i < limit; i++) assert.equal((await post('/v1/lookup', { query: A('1') })).status, 200);
  r = await post('/v1/lookup', { query: A('1') });
  assert.equal(r.status, 429);
  assert.match(r.body.message, new RegExp(`${limit} a day without signing in`));
});
