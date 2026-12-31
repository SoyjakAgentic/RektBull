/**
 * Token check sources (docs/TOKEN_CHECKS.md): RektBull's own read of the largest holders standing in for GoPlus on a
 * buy RektBull decides, the owner powers read from the bytecode, a Trade desk click that doesn't wait for a slow GoPlus,
 * the breaker, Honeypot.is (off until the owner turns it on), RugCheck read only ahead of time, the owner's alerts at a
 * provider's 80%, the explorer's pace, and the verified source kept with a proxy's implementation read from the RPC.
 * Every source is stood in at the HTTP layer (axios); no database (the checks service's memory-only cache).
 */
process.env.DATABASE_URL = '';
const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { ethers } = require('ethers');

const env = require('../src/config/env');
const cache = require('../src/lib/cache');
const breaker = require('../src/lib/breaker');
const usage = require('../src/providers/usage');
const explorer = require('../src/providers/explorer');
const tokenRisk = require('../src/services/tokenRisk');
const dd = require('../src/services/dueDiligence');

const E18 = 10n ** 18n;
const addr = () => ethers.Wallet.createRandom().address.toLowerCase();
const word = v => '0x' + (typeof v === 'bigint' ? v.toString(16) : String(v).replace(/^0x/, '').toLowerCase()).padStart(64, '0');
const sel = sig => ethers.id(sig).slice(2, 10);
const abiOf = fns => JSON.stringify(fns.map(f => JSON.parse(ethers.Fragment.from(f).format('json'))));
const ERC20_ABI = abiOf(['function transfer(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);
const DEAD = '0x000000000000000000000000000000000000dead';
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** env for these tests, put back after each. */
function setup(t, extra = {}) {
  const saved = { ...env };
  t.after(() => { Object.assign(env, saved); breaker._reset(); explorer._resetPace(); cache._memory.clear(); });
  Object.assign(env, {
    serviceRole: 'checks', databaseUrl: '', nodeEnv: 'test', zeroExApiKey: 'stand-in', etherscanApiKey: 'stand-in', blockscoutApiKey: 'stand-in',
    providerDailyLimits: {}, explorerCallsPerSecond: {}, honeypotIsEnabled: false, rugcheckEnabled: true, tokenCheckGoplusMarginMs: 1500, ...extra,
  });
  breaker._reset(); explorer._resetPace(); cache._memory.clear();
}

/**
 * The sources, by coin: { goplus: 'clean' | 'down' | { delayMs }, verified, owner, code, holders: [{ address, balance, contract }],
 * supply, holdersDown, honeypot: 'clean' | 'honeypot', proxySlot, explorerImpl }. `asked` counts each source's calls.
 */
function sources(t, coins, { rugcheck = {} } = {}) {
  const saved = { get: axios.get, post: axios.post };
  t.after(() => { axios.get = saved.get; axios.post = saved.post; });
  const asked = { goplus: 0, source: 0, holders: 0, honeypot: 0, rugcheck: 0, zeroEx: 0 };
  const contracts = new Set();
  for (const c of coins.values()) for (const h of c.holders || []) if (h.contract) contracts.add(h.address);
  axios.get = async (url, opts = {}) => {
    const q = opts.params || {};
    if (url.startsWith('https://api.gopluslabs.io/')) {
      asked.goplus++;
      const token = String(q.contract_addresses).toLowerCase();
      const c = coins.get(token);
      if (!c || c.goplus === 'down') throw Object.assign(new Error('Request failed with status code 429'), { response: { status: 429 } });
      if (c.goplus?.delayMs) await sleep(c.goplus.delayMs);
      return { data: { code: 1, result: { [token]: { is_honeypot: c.goplus?.honeypot ? '1' : '0', owner_change_balance: '0', hidden_owner: '0', cannot_sell_all: '0', buy_tax: '0', sell_tax: '0', is_mintable: '0', is_proxy: '0', is_blacklisted: '0', holders: [], lp_holders: [] } } } };
    }
    if (url === 'https://api.etherscan.io/v2/api') {
      asked.source++;
      const c = coins.get(String(q.address || '').toLowerCase()) || [...coins.values()].find(x => x.implSource && x.implSource.address === String(q.address || '').toLowerCase())?.implSource;
      if (q.action !== 'getsourcecode' || !c) return { data: { status: '0', message: 'NOTOK', result: 'Free API access is not supported for this endpoint' } };
      return { data: { status: '1', message: 'OK', result: [c.verified
        ? { SourceCode: 'contract Coin {}', ABI: c.abi || ERC20_ABI, ContractName: 'Coin', Proxy: c.explorerImpl ? '1' : '0', Implementation: c.explorerImpl || '' }
        : { SourceCode: '', ABI: 'Contract source code not verified', ContractName: '', Proxy: '0', Implementation: '' }] } };
    }
    if (url === 'https://api.blockscout.com/v2/api') {
      assert.equal(q.action, 'getTokenHolders', 'only the holder list is read from Blockscout here');
      assert.ok(q.chain_id && q.chainid === undefined, 'Blockscout PRO names the chain chain_id');
      asked.holders++;
      const c = coins.get(String(q.contractaddress).toLowerCase());
      if (!c || c.holdersDown) throw Object.assign(new Error('Request failed with status code 502'), { response: { status: 502 } });
      return { data: { status: '1', message: 'OK', result: (c.holders || []).map(h => ({ address: h.address, value: String(h.balance) })) } };
    }
    if (url.startsWith('https://base.blockscout.com/') || url.startsWith('https://arbitrum.blockscout.com/')) {
      asked.holders++;
      throw Object.assign(new Error('Request failed with status code 403'), { response: { status: 403 } });
    }
    if (url === 'https://api.honeypot.is/v2/IsHoneypot') {
      asked.honeypot++;
      const c = coins.get(String(q.address).toLowerCase());
      const bad = c?.honeypot === 'honeypot';
      if (c?.honeypot === 'unsimulated') return { data: { simulationSuccess: false, simulationError: 'no pair', honeypotResult: { isHoneypot: true, honeypotReason: 'Its owner can block sales' } } };
      return { data: { simulationSuccess: true, honeypotResult: { isHoneypot: bad, ...(bad ? { honeypotReason: 'The sale reverted' } : {}) }, simulationResult: { buyTax: 0, sellTax: bad ? 100 : 12, transferTax: 0 }, summary: { risk: bad ? 'honeypot' : 'medium' } } };
    }
    if (url.startsWith('https://api.rugcheck.xyz/v1/tokens/')) {
      asked.rugcheck++;
      const mint = url.split('/')[5];
      if (!rugcheck[mint]) throw Object.assign(new Error('Request failed with status code 400'), { response: { status: 400 } });
      return { data: rugcheck[mint] };
    }
    if (url === 'https://api.0x.org/swap/allowance-holder/price') {
      asked.zeroEx++;
      const selling = coins.has(String(q.sellToken).toLowerCase());
      return { data: selling ? { liquidityAvailable: true, buyAmount: '49000000000000000' }
        : { liquidityAvailable: true, buyAmount: String(1000n * E18), tokenMetadata: { buyToken: { buyTaxBps: '0', sellTaxBps: '0' } } } };
    }
    throw new Error(`unexpected GET ${url}`);
  };
  axios.post = async (url, body) => {
    const p0 = body.params?.[0];
    const to = String(p0?.to || p0 || '').toLowerCase();
    const c = coins.get(to);
    const ok = result => ({ data: { jsonrpc: '2.0', id: 1, result } });
    if (body.method === 'eth_call' && p0.data === '0x8da5cb5b') return ok(word(c?.owner || DEAD.slice(2)));
    if (body.method === 'eth_call' && p0.data === '0x18160ddd') return ok(word(c?.supply ?? 1000n * E18));
    if (body.method === 'eth_getStorageAt') return ok(word(c?.proxySlot || '0'));
    if (body.method === 'eth_getCode') {
      const slowOwner = [...coins.values()].find(x => x.ownerCodeDelayMs && x.owner === to);
      if (slowOwner) await sleep(slowOwner.ownerCodeDelayMs);
      if (c) return ok(c.code || '0x6080');
      const impl = [...coins.values()].find(x => x.proxySlot && x.proxySlot.toLowerCase() === to);
      if (impl) return ok(impl.implCode || '0x6080');
      return ok(contracts.has(to) ? '0x6080' : '0x');
    }
    return { data: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'execution reverted' } } };
  };
  return asked;
}

test('the bytecode: PUSH4 operands only (a push\'s data isn\'t read as code), each known power by its selector', () => {
  const code = '0x' + '63' + sel('mint(address,uint256)') + '7f' + ('63' + sel('pause()')).padEnd(64, '0') + '63' + sel('setBots(address[],bool)') + '00';
  const found = tokenRisk.pushedSelectors(code);
  assert.ok(found.has(sel('mint(address,uint256)')));
  assert.ok(found.has(sel('setBots(address[],bool)')));
  assert.ok(!found.has(sel('pause()')), 'inside PUSH32 data: not a selector the code pushes');
  assert.equal(tokenRisk.SELECTORS.get(sel('mint(address,uint256)')).power, 'mint');
  assert.ok(!tokenRisk.SELECTORS.has(sel('mint(address)')), 'a pool\'s mint(address) isn\'t taken for a power');
});

test('an unverified coin\'s powers read from its bytecode (and its implementation\'s), lowered a step when ownership is renounced; a verified coin\'s come from its ABI only', async t => {
  setup(t);
  const live = addr(); const implAddr = addr();
  const unverified = addr(); const renounced = addr(); const verified = addr(); const proxied = addr();
  const mintCode = '0x63' + sel('mint(address,uint256)') + '63' + sel('setBalance(address,uint256)') + '00';
  sources(t, new Map([
    [unverified, { goplus: 'clean', verified: false, owner: live, code: mintCode }],
    [renounced, { goplus: 'clean', verified: false, code: mintCode }],
    [verified, { goplus: 'clean', verified: true, owner: live, code: mintCode }],
    [proxied, { goplus: 'clean', verified: false, owner: live, code: '0x6080', proxySlot: implAddr, implCode: '0x63' + sel('blacklist(address)') + '00' }],
  ]));
  const scan = token => tokenRisk.scanToken({ chain: 'base', token_address: token });
  const sev = (r, id) => r.flags.find(f => f.id === id)?.severity;

  const a = await scan(unverified);
  assert.equal(sev(a, 'bytecode_mint'), 'high');
  assert.equal(sev(a, 'bytecode_balances'), 'critical');
  assert.equal(a.flags.find(f => f.id === 'bytecode_mint').source, 'bytecode (RPC)');
  assert.match(a.flags.find(f => f.id === 'bytecode_mint').evidence, /mint\(address,uint256\)/);
  assert.equal(a.verdict, 'critical');

  const b = await scan(renounced);
  assert.equal(sev(b, 'bytecode_mint'), 'medium', 'renounced: one step lower, never dropped');
  assert.equal(sev(b, 'bytecode_balances'), 'high');

  const c = await scan(verified);
  assert.deepEqual(c.flags.filter(f => f.id.startsWith('bytecode_')), [], 'verified: the ABI is the record');
  assert.deepEqual(c.checks.bytecode.powers.mint, ['mint(address,uint256)'], 'still read, as a second record');

  const d = await scan(proxied);
  assert.equal(sev(d, 'bytecode_blacklist'), 'high', 'the implementation\'s code is read too');
});

test('a buy RektBull decides: GoPlus down, RektBull\'s own read of the largest holders stands in (contracts and burns left out, sorted here); with both down it\'s refused, naming both', async t => {
  setup(t);
  const live = addr();
  const pool = addr(); const big = addr(); const small = addr();
  const standIn = addr(); const bothDown = addr(); const clean = addr();
  const holders = [
    { address: small, balance: 50n * E18 }, // unsorted: the largest comes later
    { address: pool, balance: 600n * E18, contract: true },
    { address: DEAD, balance: 100n * E18 },
    { address: big, balance: 300n * E18 },
  ];
  const asked = sources(t, new Map([
    [standIn, { goplus: 'down', verified: true, owner: live, holders }],
    [bothDown, { goplus: 'down', verified: true, owner: live, holdersDown: true }],
    [clean, { goplus: 'clean', verified: true, owner: live, holders }],
  ]));

  const r = await dd.quickCheck({ chain: 'base', token: standIn, ttl: 300 });
  assert.deepEqual(r.stand_ins, { goplus: true });
  const own = (await dd.scan('base', standIn, 300)).checks.own_holders;
  assert.equal(own.top10_people_pct, 35, 'the two wallets\' 350 of 1000: the pool and the burn address left out');
  assert.deepEqual(own.top_holders.map(h => h.address), [big, small], 'largest first');
  assert.equal(r.flags.find(f => f.id === 'concentration').severity, 'medium');
  assert.equal(r.flags.find(f => f.id === 'concentration').source, 'Blockscout / RPC');
  assert.match(r.checked_by, /^checked by RektBull only \(GoPlus: GoPlus: Request failed with status code 429\); standing in: its own read of the largest holders$/);
  const ok = dd.buyCheck('base', r);
  assert.equal(ok.ok, true, ok.reason);
  assert.match(ok.row.detail, /checked by RektBull only/);

  const svc = require('../src/checks/service');
  const launches = require('../src/services/launches');
  const forTrade = launches.forTrade;
  launches.forTrade = async () => ({ risk: 'ok', detail: 'older than a week', young: false });
  t.after(() => { launches.forTrade = forTrade; });
  const passed = await svc.coinChecks('base', standIn);
  assert.equal(passed.passed, true, passed.reason);
  assert.match(passed.checks[0].detail, /GoPlus didn't answer: RektBull's own read of the largest holders stood in/);

  const refused = await svc.coinChecks('base', bothDown);
  assert.equal(refused.passed, false);
  assert.match(refused.reason, /couldn't run in full \(GoPlus: GoPlus: Request failed with status code 429\)/);
  assert.match(refused.checks[0].detail, /RektBull's own read of the largest holders \(standing in for GoPlus\): Blockscout: /);

  // GoPlus answering: no stand-in is read.
  const before = asked.holders;
  const c = await dd.quickCheck({ chain: 'base', token: clean, ttl: 300 });
  assert.equal(asked.holders, before);
  assert.equal(c.checked_by, 'RektBull\'s own checks and GoPlus');
  assert.deepEqual(c.stand_ins, { goplus: false });
});

test('on a Trade desk click, a slow GoPlus isn\'t waited for past the margin; its answer is kept for the next check, and the cut-short scan is never one a buy RektBull decides reads', async t => {
  setup(t, { tokenCheckGoplusMarginMs: 100 });
  const coin = addr();
  const asked = sources(t, new Map([[coin, { goplus: { delayMs: 700 }, verified: true, owner: addr() }]]));
  const t0 = Date.now();
  const fast = await dd.quickCheck({ chain: 'base', token: coin, fast: true });
  assert.ok(Date.now() - t0 < 600, `a click waited ${Date.now() - t0} ms`);
  assert.match(fast.checked_by, /^checked by RektBull only \(GoPlus: GoPlus didn't answer within 0.1 seconds of RektBull's own checks/);
  assert.equal(fast.stand_ins.goplus, false, 'a slow GoPlus has no stand-in: a click only');
  assert.equal(asked.holders, 0, 'nor is one read');
  assert.equal(await cache.get('scan:base:' + coin), undefined, 'not kept as a full scan');

  // Its read went on: a check after it lands takes it from what's kept, with no second call.
  await sleep(800);
  const full = await dd.quickCheck({ chain: 'base', token: coin });
  assert.equal(full.checked_by, 'RektBull\'s own checks and GoPlus');
  assert.equal(asked.goplus, 1);
  // A full scan is kept, and the next click takes it.
  const again = await dd.quickCheck({ chain: 'base', token: coin, fast: true });
  assert.equal(again.checked_by, 'RektBull\'s own checks and GoPlus');
});

test('the breaker: five GoPlus failures in a row and it\'s skipped for a minute, then one trial call; a daily limit\'s refusal isn\'t a failure', async t => {
  setup(t);
  const coins = Array.from({ length: 7 }, () => addr());
  const asked = sources(t, new Map(coins.map(c => [c, { goplus: 'down' }])));
  for (const c of coins.slice(0, 5)) await tokenRisk.goplus('base', c);
  assert.equal(asked.goplus, 5);
  const skipped = await tokenRisk.goplus('base', coins[5]);
  assert.equal(asked.goplus, 5, 'skipped, not asked');
  assert.match(skipped.not_checked, /skipped for now after repeated failures/);
  // A minute on: one trial goes through.
  const st = breaker._states.get('goplus');
  st.openUntil = Date.now() - 1;
  await tokenRisk.goplus('base', coins[6]);
  assert.equal(asked.goplus, 6);
  assert.ok(breaker.isOpen('goplus'), 'the trial failed: open again');

  breaker._reset();
  await assert.rejects(breaker.call('x', async () => { throw new usage.ProviderLimitError('x'); }));
  assert.equal(breaker._states.get('x').fails, 0);
});

test('Honeypot.is: never asked while off; on, asked only when GoPlus didn\'t answer, only on the chains it covers, its honeypot critical and its tax counted', async t => {
  setup(t);
  const hp = addr(); const fine = addr(); const gpUp = addr();
  const asked = sources(t, new Map([
    [hp, { goplus: 'down', verified: true, owner: addr(), honeypot: 'honeypot', holders: [{ address: addr(), balance: 10n * E18 }] }],
    [fine, { goplus: 'down', verified: true, owner: addr(), holders: [{ address: addr(), balance: 10n * E18 }] }],
    [gpUp, { goplus: 'clean', verified: true, owner: addr() }],
  ]));
  const off = await tokenRisk.scanToken({ chain: 'base', token_address: hp });
  assert.equal(asked.honeypot, 0);
  assert.equal(off.checks.honeypot_is, undefined, 'off: not listed as a check that didn\'t run');

  env.honeypotIsEnabled = true;
  cache._memory.clear();
  const on = await tokenRisk.scanToken({ chain: 'base', token_address: hp, ttl: 300 });
  assert.equal(asked.honeypot, 1);
  const f = on.flags.find(x => x.id === 'honeypot');
  assert.deepEqual([f.severity, f.source], ['critical', 'Honeypot.is']);
  assert.match(on.disagreements.join(' '), /0x could sell it straight back, but Honeypot.is calls it a honeypot/);

  const taxed = await tokenRisk.scanToken({ chain: 'base', token_address: fine, ttl: 300 });
  assert.equal(taxed.flags.find(x => x.id === 'tax').severity, 'high', '12% to sell, by Honeypot.is (0x said none)');
  assert.equal(taxed.flags.filter(x => x.id === 'tax').length, 1);

  await tokenRisk.scanToken({ chain: 'base', token_address: gpUp, ttl: 300 });
  assert.equal(asked.honeypot, 2, 'GoPlus answered: not asked');
  const arb = await require('../src/providers/honeypotis').check('arbitrum', fine);
  assert.match(arb.not_checked, /only Ethereum, BNB Chain and Base/);
});

test('RugCheck on Solana: never waited for; a check takes only what was read ahead of time, its risks at most medium', async t => {
  setup(t);
  const mint = 'Rug1111111111111111111111111111111111111111';
  const asked = sources(t, new Map(), { rugcheck: { [mint]: { risks: [
    { name: 'Single holder ownership', level: 'danger', description: 'One holder has most of the supply', value: '91%' },
    { name: 'Mutable metadata', level: 'warn', description: 'Token metadata can be changed by the owner', value: '' },
    { name: 'Low amount of LP Providers', level: 'info', description: 'Few', value: '' },
  ], score_normalised: 80, lpLockedPct: 0 } } });
  const rpc = require('../src/providers/rpc'); const jup = require('../src/providers/jupiter');
  const saved = { sol: rpc.solanaRpc, quote: jup.quote };
  t.after(() => { rpc.solanaRpc = saved.sol; jup.quote = saved.quote; });
  rpc.solanaRpc = async method => {
    if (method === 'getAccountInfo') return { value: { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: { parsed: { info: { supply: '1000', decimals: 6, mintAuthority: null, freezeAuthority: null } } } } };
    if (method === 'getTokenLargestAccounts') return { value: [{ address: 'Acc1111111111111111111111111111111111111111', amount: '100' }] };
    if (method === 'getMultipleAccounts') return { value: [null] };
    throw new Error(`unexpected ${method}`);
  };
  jup.quote = async ({ amount }) => BigInt(amount) * 98n / 100n;

  const first = await dd.quickCheck({ chain: 'solana', token: mint });
  assert.equal(first.not_checked.find(n => n.check === 'rugcheck').reason, 'RugCheck is read ahead of time and hasn\'t been read for this coin yet');
  assert.equal(first.verdict, 'low');
  await sleep(50); // the background read
  assert.equal(asked.rugcheck, 1);
  const second = await dd.quickCheck({ chain: 'solana', token: mint });
  const rc = second.flags.filter(f => f.source === 'RugCheck');
  assert.deepEqual(rc.map(f => [f.title, f.severity]), [['RugCheck: Single holder ownership', 'medium'], ['RugCheck: Mutable metadata', 'low']]);
  assert.equal(second.verdict, 'medium', 'raised to medium at most');
  assert.equal(dd.buyCheck('solana', second).ok, true, 'never a refusal on its own');
  assert.equal(asked.rugcheck, 1, 'kept: not asked again');

  env.rugcheckEnabled = false;
  const off = await dd.quickCheck({ chain: 'solana', token: mint });
  assert.equal(off.flags.filter(f => f.source === 'RugCheck').length, 0);
});

test('a provider\'s daily limit: the owner is alerted once at 80%, and once when only exits may use it; the checks service only logs', async t => {
  setup(t, { serviceRole: 'all', databaseUrl: 'postgres://stand-in', adminWallets: [addr()], providerDailyLimits: { stub80: 10, stubchk: 10 }, providerExitReservePct: 10 });
  const db = require('../src/config/db'); const owners = require('../src/alerts/owners');
  const saved = { query: db.query, alert: owners.alertOwners };
  t.after(() => { db.query = saved.query; owners.alertOwners = saved.alert; });
  db.query = async () => ({ rows: [] });
  const alerts = [];
  owners.alertOwners = async (meta, kind, title) => { alerts.push({ kind, title, monitorKind: meta.monitorKind }); return 1; };
  for (let i = 0; i < 9; i++) await usage.track('stub80', async () => 'ok');
  await assert.rejects(usage.track('stub80', async () => 'ok'), /except what's kept for exits/);
  await assert.rejects(usage.track('stub80', async () => 'ok'));
  await usage.protective(() => usage.track('stub80', async () => 'ok')); // an exit still goes
  await sleep(10);
  assert.deepEqual(alerts.map(a => a.kind), ['provider_warn:stub80', 'provider_reads:stub80']);
  assert.match(alerts[0].title, /stub80 has used 80% of today's limit \(8 of 10 calls\)/);
  assert.equal(alerts[0].monitorKind, 'provider_usage');

  env.serviceRole = 'checks';
  for (let i = 0; i < 9; i++) await usage.track('stubchk', async () => 'ok');
  await sleep(10);
  assert.equal(alerts.length, 2, 'the checks service writes no alert');
});

test('the explorer: calls paced at EXPLORER_CALLS_PER_SECOND; the holder list asked of Blockscout only, sorted largest first', async t => {
  setup(t, { explorerCallsPerSecond: { etherscan: 5 } });
  const saved = axios.get;
  t.after(() => { axios.get = saved; });
  const at = [];
  axios.get = async (url, opts) => {
    at.push([url, Date.now(), opts.params.action]);
    if (opts.params.action === 'getTokenHolders') return { data: { status: '1', result: [{ address: '0x' + '01'.repeat(20), value: '5' }, { address: '0x' + '02'.repeat(20), value: '50' }, { address: 'bad', value: '9' }] } };
    return { data: { status: '1', result: [] } };
  };
  await Promise.all([1, 2, 3].map(() => explorer.explorerGet('ethereum', { module: 'proxy', action: 'eth_blockNumber' })));
  const times = at.map(a => a[1]);
  assert.ok(times[2] - times[0] >= 380, `three calls at 5 a second take at least 400 ms (took ${times[2] - times[0]})`);
  at.length = 0;
  const h = await explorer.tokenHolders('ethereum', '0x' + 'ab'.repeat(20));
  assert.deepEqual(at.map(a => a[0]), ['https://api.blockscout.com/v2/api'], 'Etherscan isn\'t asked: its holder list is paid only');
  assert.deepEqual(h.map(x => x.balance), ['50', '5']);
});

test('the verified source is kept (an address\'s code can\'t change); a proxy\'s implementation is the RPC\'s slot now, not the explorer\'s record', async t => {
  setup(t);
  const coin = addr(); const oldImpl = addr(); const newImpl = addr();
  const asked = sources(t, new Map([[coin, { goplus: 'clean', verified: true, owner: addr(), explorerImpl: oldImpl, proxySlot: newImpl, implSource: { address: newImpl, verified: true } }]]));
  const a = await tokenRisk.scanToken({ chain: 'base', token_address: coin, ttl: 300 });
  assert.equal(a.checks.source.implementation, newImpl);
  const n = asked.source;
  await tokenRisk.scanToken({ chain: 'base', token_address: coin, ttl: 300 });
  assert.equal(asked.source, n, 'both sources kept: the explorer isn\'t asked again');
});

test('CodeRabbit on #277: a verified coin\'s own setBalance is critical; a verified proxy whose implementation can\'t be read keeps the bytecode\'s powers', async t => {
  setup(t);
  const live = addr(); const implAddr = addr();
  const setter = addr(); const proxy = addr();
  sources(t, new Map([
    [setter, { goplus: 'down', verified: true, owner: live, abi: abiOf(['function transfer(address,uint256) returns (bool)', 'function setBalance(address,uint256)']),
      holders: [{ address: addr(), balance: 10n * E18 }] }],
    [proxy, { goplus: 'clean', verified: true, owner: live, code: '0x6080', proxySlot: implAddr, implCode: '0x63' + sel('setBots(address[],bool)') + '00' }],
  ]));
  const r = await dd.quickCheck({ chain: 'base', token: setter, ttl: 300 });
  const f = r.flags.find(x => x.id === 'power_balances');
  assert.deepEqual([f?.severity, f?.source], ['critical', 'verified ABI']);
  assert.deepEqual(r.stand_ins, { goplus: true });
  assert.equal(dd.buyCheck('base', r).ok, false, 'GoPlus down and the stand-in passing: the ABI\'s balance power still refuses it');

  const p = await tokenRisk.scanToken({ chain: 'base', token_address: proxy, ttl: 300 });
  assert.equal(p.checks.source.implementation_verified, false);
  assert.equal(p.flags.find(x => x.id === 'bytecode_blacklist')?.severity, 'high', 'the implementation\'s code is the only record of its powers');
});

test('CodeRabbit on #277: on a click, GoPlus\'s margin starts after the powers\' holders are read, and a GoPlus that lands meanwhile counts', async t => {
  setup(t, { tokenCheckGoplusMarginMs: 20 });
  const owner = addr(); const coin = addr();
  sources(t, new Map([[coin, { goplus: { delayMs: 60, honeypot: true }, verified: true, owner, ownerCodeDelayMs: 150 }]]));
  const r = await dd.quickCheck({ chain: 'base', token: coin, fast: true });
  assert.equal(r.flags.find(x => x.id === 'honeypot')?.severity, 'critical', 'GoPlus answered while the owner was read: its honeypot counts');
  assert.equal(r.checked_by, 'RektBull\'s own checks and GoPlus');
});

test('CodeRabbit on #277: the admin switch covers what RugCheck had kept; Honeypot.is\'s honeypot stands when its trade couldn\'t run; pacing holds no slot for a switched-off explorer; a failed owner alert is tried again', async t => {
  setup(t, { serviceRole: 'all' });
  const settings = require('../src/admin/settings');
  const savedGet = settings.get;
  t.after(() => { settings.get = savedGet; });
  const off = new Set();
  settings.get = k => (off.has(k) ? { off: true } : savedGet.call(settings, k));

  // RugCheck: kept, then switched off.
  const mint = 'Kept111111111111111111111111111111111111111';
  await cache.set(`rugcheck:${mint}`, { source: 'RugCheck', risks: [{ name: 'x', level: 'danger', description: '', value: '' }] }, 600);
  const rugcheck = require('../src/providers/rugcheck');
  assert.ok(await rugcheck.known(mint));
  off.add('provider:rugcheck');
  assert.equal(await rugcheck.known(mint), null, 'switched off: what was kept isn\'t used');

  // Honeypot.is: its simulation failed but it names a honeypot.
  const hp = require('../src/providers/honeypotis');
  const s = hp.shape({ simulationSuccess: false, honeypotResult: { isHoneypot: true, honeypotReason: 'Its owner can block sales' } });
  assert.deepEqual([s.simulated, s.honeypot, s.honeypot_reason], [false, true, 'Its owner can block sales']);
  assert.equal(hp.shape({ simulationSuccess: false, honeypotResult: { isHoneypot: false } }).honeypot, null, '"not a honeypot" only from a simulation');

  // Pacing: Etherscan switched off; Blockscout answers at once.
  env.explorerCallsPerSecond = { etherscan: 1, blockscout: 1000 };
  off.add('provider:etherscan');
  const savedAx = axios.get;
  t.after(() => { axios.get = savedAx; });
  axios.get = async url => ({ data: { status: '1', result: url } });
  const t0 = Date.now();
  await Promise.all([1, 2, 3, 4].map(() => explorer.explorerGet('ethereum', { module: 'proxy', action: 'eth_blockNumber' })));
  assert.ok(Date.now() - t0 < 300, `four calls waited ${Date.now() - t0} ms on a switched-off explorer`);

  // A failed owner alert: tried again once a minute has passed.
  env.databaseUrl = 'postgres://stand-in'; env.adminWallets = [addr()]; env.providerDailyLimits = { stubretry: 10 };
  const db = require('../src/config/db'); const owners = require('../src/alerts/owners');
  const saved = { query: db.query, alert: owners.alertOwners };
  t.after(() => { db.query = saved.query; owners.alertOwners = saved.alert; });
  db.query = async () => ({ rows: [] });
  let tries = 0;
  owners.alertOwners = async () => { tries++; if (tries === 1) throw new Error('database down'); return 1; };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (let i = 0; i < 9; i++) await usage.track('stubretry', async () => 'ok');
  await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
  assert.equal(tries, 1);
  await assert.rejects(usage.track('stubretry', async () => 'ok'));
  await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
  assert.equal(tries, 2, 'the reserve\'s alert is its own');
  t.mock.timers.tick(60_000);
  await assert.rejects(usage.track('stubretry', async () => 'ok'));
  await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
  assert.equal(tries, 2, 'the reserve\'s alert was written: not again');
  usage._counts.set(`stubretry|${new Date().toISOString().slice(0, 10)}`, 8);
  await usage.track('stubretry', async () => 'ok');
  await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
  assert.equal(tries, 3, 'the 80% alert that failed is tried again after a minute');
});
