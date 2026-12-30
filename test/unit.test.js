const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const catalog = require('../src/payments/catalog');
const siwe = require('../src/auth/siwe');
const usage = require('../src/providers/usage');
const { refusedForPlan, blockscoutSourceRow } = require('../src/providers/explorer');
const { evmFlags, disagreements } = require('../src/services/tokenRisk');
const { parseTarget } = require('../src/services/dueDiligence');
const cache = require('../src/lib/cache');

test('catalog: RektBull\'s only rates are fees on what goes through, and pages name them', () => {
  assert.deepEqual(Object.keys(catalog.PRODUCTS).sort(), ['airdrop_claim', 'polymarket_profit']);
  assert.equal(catalog.product('airdrop_claim').fee_bps, 500);
  assert.equal(catalog.product('polymarket_profit').fee_bps, 1000);
  assert.deepEqual(catalog.editable('airdrop_claim'), ['fee_bps']);
  assert.equal(catalog.fill('{{fee:airdrop_claim}} of what arrives'), '5% of what arrives');
  assert.equal(catalog.fill('{{fee:nope}}'), '{{fee:nope}}', 'an unknown fee is left as it is, never guessed');
  assert.equal(catalog.fill('{{price:token_report}}'), '{{price:token_report}}', 'prices are gone: nothing fills them');
  assert.ok(catalog.publicCatalog().every(p => !('price_cents' in p) && typeof p.fee_bps === 'number'));
  assert.throws(() => catalog.product('pro_30d'), /unknown product/);
});

test('sign-in: only the wallet that signed the exact message passes', async () => {
  const wallet = ethers.Wallet.createRandom();
  const other = ethers.Wallet.createRandom();
  const now = new Date('2026-11-01T00:00:00Z');
  const message = siwe.buildMessage({ address: wallet.address, chainId: 8453, nonce: 'abc123', issuedAt: now, expiresAt: new Date(now.getTime() + 600000), domain: 'rektbull.com', uri: 'https://rektbull.com' });
  assert.match(message, /^rektbull\.com wants you to sign in with your Ethereum account:\n0x/);
  assert.match(message, /does not move funds/);
  const sig = await wallet.signMessage(message);
  assert.equal(siwe.signedBy(message, sig, wallet.address), true);
  assert.equal(siwe.signedBy(message, sig, other.address), false);
  assert.equal(siwe.signedBy(message.replace('8453', '1'), sig, wallet.address), false, 'a changed message must fail');
  assert.equal(siwe.signedBy(message, '0xdeadbeef', wallet.address), false);
});

test('token checks list every check that could not run, with its reason', () => {
  const { notChecked } = require('../src/services/dueDiligence');
  const out = notChecked({
    source: { verified: true },
    trading: { not_checked: 'no 0x API key (ZEROEX_API_KEY)' },
    goplus: { not_checked: 'GoPlus does not cover this chain' },
    holders: { source: 'RPC', roles: { not_checked: 'Role holders: timeout' } },
  }, { not_checked: 'DexScreener: 429' });
  assert.deepEqual(out, [
    { check: 'trading', reason: 'no 0x API key (ZEROEX_API_KEY)' },
    { check: 'goplus', reason: 'GoPlus does not cover this chain' },
    { check: 'holders.roles', reason: 'Role holders: timeout' },
    { check: 'market', reason: 'DexScreener: 429' },
  ]);
  assert.deepEqual(notChecked({ source: { verified: true } }, { source: 'DexScreener', pairs: 2 }), []);
});

test('sign-in: smart wallets are checked with EIP-1271 if deployed, EIP-6492 if not, read-only', async () => {
  const erc6492 = require('../src/auth/erc6492');
  const rpc = require('../src/providers/rpc');
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const wallet = '0x' + 'cb'.repeat(20);
  const factory = '0x' + 'fa'.repeat(20);
  const message = siwe.buildMessage({ address: wallet, chainId: 84532, nonce: 'n', issuedAt: new Date(), expiresAt: new Date(Date.now() + 600000) });
  const inner = '0x' + '11'.repeat(65);
  const wrapped = coder.encode(['address', 'bytes', 'bytes'], [factory, '0xabcd', inner]) + erc6492.SUFFIX;

  assert.equal(erc6492.isWrapped(inner), false);
  assert.equal(erc6492.isWrapped(wrapped), true);
  assert.deepEqual({ ...erc6492.unwrap(wrapped) }, { factory: ethers.getAddress(factory), factoryCalldata: '0xabcd', signature: inner });
  assert.equal(erc6492.unwrap('0x' + '00'.repeat(4) + erc6492.SUFFIX), null, 'a broken wrapper is refused');

  const calls = [];
  const fake = ({ code, answer }) => async (chain, method, params) => {
    calls.push({ chain, method, params });
    if (method === 'eth_getCode') return code;
    if (method === 'eth_call') return answer(params[0]);
    throw new Error(method);
  };
  const real = rpc.evmRpc;
  try {
    // Not deployed: one deployless eth_call (no `to`) to the check, with the wrapper's parts.
    rpc.evmRpc = fake({ code: '0x', answer: tx => (tx.to ? '0x' : '0x01') });
    assert.equal(await siwe.signedByContract(message, wrapped, wallet), true);
    const call = calls.find(c => c.method === 'eth_call');
    assert.equal(call.chain, 'base-sepolia');
    assert.equal(call.params[0].to, undefined, 'a deployless call, never a transaction');
    assert.equal(call.params[0].data, erc6492.checkCallData(wallet, ethers.hashMessage(message), { factory, factoryCalldata: '0xabcd', signature: inner }));
    rpc.evmRpc = fake({ code: '0x', answer: () => '0x00' });
    assert.equal(await siwe.signedByContract(message, wrapped, wallet), false, 'the check said no');
    rpc.evmRpc = fake({ code: '0x', answer: () => '0x01' });
    assert.equal(await siwe.signedByContract(message, inner, wallet), false, 'not deployed and not wrapped: nothing to check');

    // Deployed: EIP-1271 on the wallet, with the signature inside any wrapper.
    calls.length = 0;
    rpc.evmRpc = fake({ code: '0x6000', answer: tx => (tx.to === wallet ? '0x1626ba7e' + '0'.repeat(56) : '0x') });
    assert.equal(await siwe.signedByContract(message, wrapped, wallet), true);
    const sent = new ethers.Interface(['function isValidSignature(bytes32,bytes)']).decodeFunctionData('isValidSignature', calls.find(c => c.method === 'eth_call').params[0].data);
    assert.equal(sent[1], inner, 'the wrapper is removed for a deployed wallet');
    assert.equal(await siwe.signedByContract(message, inner, wallet), true);

    rpc.evmRpc = async () => { throw new Error('rpc down'); };
    assert.equal(await siwe.signedByContract(message, wrapped, wallet), false, 'an RPC failure never signs anyone in');
    assert.equal(await siwe.signedByContract(message.replace('Chain ID: 84532', 'Chain ID: 999'), wrapped, wallet), false, 'unknown chain');
  } finally {
    rpc.evmRpc = real;
  }
});

test('explorer logs: paged by block range, without duplicates, and incomplete when pages run out', async () => {
  const explorer = require('../src/providers/explorer');
  const real = explorer.explorerGet;
  const log = (block, i) => ({ blockNumber: '0x' + block.toString(16), logIndex: '0x' + i.toString(16), transactionHash: '0x' + String(block).padStart(64, '0'), topics: [] });
  const seen = [];
  try {
    // 1,000 logs ending in block 50, then the rest of block 50 again plus two more.
    explorer.explorerGet = async (chain, params) => {
      seen.push(params.fromBlock);
      if (params.fromBlock === 0) return { status: '1', result: Array.from({ length: 1000 }, (_, i) => log(i < 999 ? 1 + Math.floor(i / 25) : 50, i)) };
      return { status: '1', result: [log(50, 999), log(50, 1000), log(51, 0)] };
    };
    const out = await explorer.explorerLogs('base', { topic0: '0xaa', topic1: '0xbb' });
    assert.deepEqual(seen, [0, 50]);
    assert.equal(out.logs.length, 1002, 'the repeated log is counted once');
    assert.equal(out.complete, true);

    explorer.explorerGet = async () => ({ status: '1', result: Array.from({ length: 1000 }, (_, i) => log(7, i)) });
    const capped = await explorer.explorerLogs('base', { topic0: '0xaa' }, { maxPages: 2 });
    assert.equal(capped.complete, false, 'still more when the pages ran out');

    explorer.explorerGet = async () => ({ status: '0', message: 'No records found', result: [] });
    assert.deepEqual(await explorer.explorerLogs('base', { topic0: '0xaa' }), { logs: [], complete: true });
    explorer.explorerGet = async () => ({ status: '0', message: 'NOTOK', result: 'Max rate limit reached' });
    await assert.rejects(explorer.explorerLogs('base', { topic0: '0xaa' }), /Max rate limit reached/);
  } finally {
    explorer.explorerGet = real;
  }
});

test('AI cost estimate: list prices per million tokens; unknown models are recorded without a guess', () => {
  const claude = require('../src/ai/claude');
  assert.equal(claude.estimateUsd('claude-opus-5-5', { input_tokens: 5000, output_tokens: 2500 }), 0.07, '5K in + 2.5K out on Opus 5.5 is 7 cents');
  assert.equal(claude.estimateUsd('some-future-model', { input_tokens: 1, output_tokens: 1 }), null);
});

test('alert transports: a blocked bot or a missing chat switches the channel off; our own bad message does not', async () => {
  const axios = require('axios');
  const { telegram } = require('../src/alerts/transports');
  const real = axios.post;
  const fail = (status, description) => { axios.post = async () => { throw Object.assign(new Error('x'), { response: { status, data: { description } } }); }; };
  try {
    fail(403, 'Forbidden: bot was blocked by the user');
    await assert.rejects(telegram.send('1', { text: 'hi' }), e => e.permanent === true);
    fail(400, 'Bad Request: chat not found');
    await assert.rejects(telegram.send('1', { text: 'hi' }), e => e.permanent === true);
    fail(400, 'Bad Request: message is too long');
    await assert.rejects(telegram.send('1', { text: 'hi' }), e => !e.permanent, 'retried, not switched off');
    fail(429, 'Too Many Requests');
    await assert.rejects(telegram.send('1', { text: 'hi' }), e => !e.permanent);
    let body;
    axios.post = async (url, b) => { body = b; return { data: { ok: true } }; };
    await telegram.send('1', { text: 'hi', url: 'http://localhost/x', action: 'Open' });
    assert.equal(body.reply_markup, undefined, 'Telegram buttons need https links');
    await telegram.send('1', { text: 'hi', url: 'https://rektbull.com/safety', action: 'Open' });
    assert.deepEqual(body.reply_markup.inline_keyboard[0][0], { text: 'Open', url: 'https://rektbull.com/safety' });
  } finally {
    axios.post = real;
  }
});

test('provider limits: warn at 80%, block at 100%', () => {
  assert.equal(usage.level(10, undefined), 'ok');
  assert.equal(usage.level(79, 100), 'ok');
  assert.equal(usage.level(80, 100), 'warn');
  assert.equal(usage.level(100, 100), 'blocked');
});

test('explorer fallback: plan refusals move on, empty results do not', () => {
  assert.equal(refusedForPlan({ status: '0', message: 'NOTOK', result: 'Free API access is not supported for this chain. Please upgrade your api plan' }), true);
  assert.equal(refusedForPlan({ status: '0', message: 'NOTOK', result: 'Max rate limit reached' }), true);
  assert.equal(refusedForPlan({ status: '0', message: 'No records found', result: [] }), false);
  assert.equal(refusedForPlan({ status: '1', message: 'OK', result: [] }), false);
  const row = blockscoutSourceRow({ ABI: '[]', SourceCode: 'x', IsProxy: 'true', ImplementationAddress: '0xabc' });
  assert.equal(row.Proxy, '1');
  assert.equal(row.Implementation, '0xabc');
});

test('token risk flags: honeypot is critical; a renounced owner-only power is info', () => {
  const base = { source: { verified: true, powers: { mint: [], pause: [], blacklist: [], fees: [], limits: [], trading: [] } }, ownership: { renounced: false }, trading: {}, gp: {} };
  const honeypot = evmFlags({ ...base, gp: { honeypot: true } });
  assert.equal(honeypot.find(f => f.id === 'honeypot').severity, 'critical');

  const minted = { ...base.source, powers: { ...base.source.powers, mint: ['mint'] } };
  assert.equal(evmFlags({ ...base, source: minted }).find(f => f.id === 'power_mint').severity, 'high');
  assert.equal(evmFlags({ ...base, source: minted, ownership: { renounced: true, owner: '0x000000000000000000000000000000000000dead' } }).find(f => f.id === 'power_mint').severity, 'info');

  assert.equal(evmFlags({ ...base, source: { verified: false } }).find(f => f.id === 'unverified').severity, 'high');

  // One flag a role holder, its id naming the holder: confirming one holder never covers another found since.
  const A = '0x' + 'a'.repeat(40), B = '0x' + 'B'.repeat(40);
  const roles = { list: [{ role: 'MINTER_ROLE', power: 'mint', holders: [{ address: A, one_key: true, label: 'a wallet' }, { address: B, one_key: true, label: 'a wallet' }] }] };
  const held = evmFlags({ ...base, holders: { roles } }).filter(f => f.id.startsWith('role_'));
  assert.deepEqual(held.map(f => [f.id, f.severity]), [[`role_mint:${A}`, 'high'], [`role_mint:${B.toLowerCase()}`, 'high']]);
  assert.match(disagreements({ sellable: true }, { honeypot: true })[0], /GoPlus calls it a honeypot/);
});

test('due diligence input: chain and address are checked before anything is read', () => {
  assert.deepEqual(parseTarget({ chain: 'BASE', token_address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' }), { chain: 'base', token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' });
  assert.match(parseTarget({ chain: 'base', token_address: 'nope' }).error, /contract address/);
  assert.match(parseTarget({ chain: 'tron', token_address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' }).error, /chain must be one of/);
  assert.equal(parseTarget({ chain: 'solana', token_address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }).token, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
});

test('memory cache expires entries', () => {
  cache._memSet('k', 1, 10, 1000);
  assert.equal(cache._memGet('k', 5000), 1);
  assert.equal(cache._memGet('k', 11001), undefined);
});

test('AI cost: a call is priced at its model\'s list price; an unknown model at the dearest listed one', () => {
  const claude = require('../src/ai/claude');
  assert.equal(claude.costOf('claude-opus-5-5', { input_tokens: 10000, output_tokens: 4000 }), 0.12);
  assert.equal(claude.costOf('some-new-model', { input_tokens: 10000, output_tokens: 4000 }), 0.12, 'priced at the dearest listed model');
});
