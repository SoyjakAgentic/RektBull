/**
 * The token page (Trade desk, stage 1): its facts with their sources, the
 * creator's holdings read now, links checked for phishing, trades seen from
 * the token's side of the pool, candles, and what it says when a source is down.
 * Every provider is a stand-in; no network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test';
const env = require('../src/config/env');
env.databaseUrl = ''; // the in-process cache only

const axios = require('axios');
const cache = require('../src/lib/cache');
const dexscreener = require('../src/providers/dexscreener');
const gt = require('../src/providers/geckoterminal');
const goplus = require('../src/providers/goplus');
const tokenSignals = require('../src/services/tokenSignals');
const launchpads = require('../src/services/launchpads');
const mc = require('../src/providers/multicall');
const rpc = require('../src/providers/rpc');
const tokenPage = require('../src/services/tokenPage');

const TOKEN = '0x' + 'ab'.repeat(20);
const POOL = '0x' + 'cd'.repeat(20);
const CREATOR = '0x' + 'c0'.repeat(20);
const WETH = '0x4200000000000000000000000000000000000006';
const LOCKER = '0x' + '1c'.repeat(20);

test('the token page', async t => {
  const vcontrols = require('../src/trade/virtualsControls');
  const saved = { market: dexscreener.market, gp: tokenSignals.goplusReport, id: launchpads.identify, phish: goplus.phishingSite, mc: mc.multicall, get: axios.get, retry: gt.RETRY_MS, agent: vcontrols.isAgentToken };
  vcontrols.isAgentToken = async () => false; // the coin's own code: not an AgentToken (no node in this test)
  t.after(() => {
    vcontrols.isAgentToken = saved.agent;
    dexscreener.market = saved.market; tokenSignals.goplusReport = saved.gp; launchpads.identify = saved.id;
    goplus.phishingSite = saved.phish; mc.multicall = saved.mc; axios.get = saved.get; gt.RETRY_MS = saved.retry;
  });
  gt.RETRY_MS = 0;
  const fresh = () => { cache._memory.clear(); tokenPage._reset(); };

  dexscreener.market = async () => ({
    source: 'DexScreener', pairs: 2, price_usd: 0.00074, change_24h_pct: -3.2, liquidity_usd_total: 120000, volume_24h_usd: 50000, market_cap_usd: 900000,
    first_pair_created_at: new Date(Date.now() - 30 * 3600000).toISOString(),
    main_pair: { dex: 'uniswap', address: POOL, quote: 'WETH' }, token_name: 'Test Coin', token_symbol: 'TEST',
    links: [{ label: 'Website', url: 'https://test.example/' }, { label: 'Twitter', url: 'https://x.com/test' }, { label: 'Claim', url: 'https://claim-test.example/airdrop' }],
  });
  tokenSignals.goplusReport = async () => ({
    honeypot: false, holder_count: 4200, top10_people_pct: 22.5, creator_address: CREATOR,
    top_holders: [
      { address: POOL, is_contract: true, is_locked: false, share: 0.41 },
      { address: LOCKER, is_contract: true, is_locked: true, tag: 'UNCX', share: 0.2 },
      { address: '0x000000000000000000000000000000000000dEaD', is_contract: false, is_locked: false, share: 0.1 },
      { address: CREATOR, is_contract: false, is_locked: false, share: 0.05 },
      { address: '0x' + '77'.repeat(20), is_contract: false, is_locked: false, share: null },
    ],
  });
  launchpads.identify = async () => ({ launchpad: null });
  goplus.phishingSite = async origin => {
    if (origin === 'https://claim-test.example') return { phishing: true };
    if (origin === 'https://x.com') throw new Error('timeout');
    return { phishing: false };
  };
  let creatorBalance = 30n;
  mc.multicall = async (_chain, calls) => calls.map(c => ({ ok: true, value: [c.fn === 'balanceOf' ? creatorBalance : 1000n] }));

  await t.test('facts, each with its source; holders marked; the creator\'s share read now; links checked', async () => {
    fresh();
    const p = await tokenPage.page({ chain: 'BASE', token: TOKEN.toUpperCase().replace('0X', '0x') });
    assert.equal(p.chain, 'base');
    assert.equal(p.token, TOKEN);
    assert.equal(p.symbol, 'TEST');
    assert.equal(p.market.price_usd, 0.00074);
    assert.equal(p.market.age_hours, 30);
    assert.match(p.market.source, /DexScreener/);
    assert.deepEqual(p.pool, { address: POOL, dex: 'uniswap', quote: 'WETH', source: 'DexScreener: its most liquid pair' });
    assert.deepEqual(p.holders.top.map(h => [h.kind, h.pct]), [['pool', 41], ['locked', 20], ['burn', 10], ['creator', 5], ['wallet', null]]);
    assert.equal(p.holders.top[1].tag, 'UNCX');
    assert.match(p.holders.source, /GoPlus/);
    // GoPlus said 5% (cached); the chain says 3% now: the page shows now.
    assert.deepEqual([p.creator.address, p.creator.holds_pct], [CREATOR, 3]);
    assert.match(p.creator.source, /GoPlus.*read now from Base/);
    assert.deepEqual(p.links.list.map(l => [l.host, l.phishing, l.checked]), [['test.example', false, true], ['x.com', null, false], ['claim-test.example', true, true]]);
    assert.match(p.links.list[1].not_checked, /phishing list couldn't be read: timeout/);
    assert.equal(p.launchpad, null);
    assert.ok(p.flags.flags.length, 'GoPlus\'s flags, from the same report');
  });

  await t.test('a Virtuals token on its curve: the creator from Virtuals\' contract, its links, how close it is to graduating', async () => {
    fresh();
    const m = dexscreener.market;
    dexscreener.market = async () => ({ source: 'DexScreener', pairs: 0, note: 'No trading pairs found on this chain' });
    launchpads.identify = async () => ({ launchpad: 'virtuals', name: 'Virtuals', ticker: 'VCOIN', creator: '0x' + 'f1'.repeat(20), state: 'curve', link: 'https://app.virtuals.io/prototypes/x', source: 'Virtuals\' Bonding contract',
      links: [{ label: 'Twitter', url: 'https://x.com/vcoin' }],
      curve: { progress_pct: 62.5, in_curve: 4100, in_curve_symbol: 'VIRTUAL', graduates_at: 125000000, buy_tax_pct: 1, sell_tax_pct: 1 } });
    goplus.phishingSite = async () => ({ phishing: false });
    const p = await tokenPage.page({ chain: 'base', token: TOKEN });
    assert.equal(p.symbol, 'VCOIN');
    assert.equal(p.pool, null);
    assert.equal(p.launchpad.curve.progress_pct, 62.5);
    assert.equal(p.creator.address, '0x' + 'f1'.repeat(20));
    assert.match(p.creator.source, /Virtuals' contract/);
    assert.deepEqual(p.links.list.map(l => l.host), ['x.com']);
    assert.match(p.links.source, /creator's links on Virtuals/);
    // No pool: no trades and no chart, each saying why.
    const tr = await tokenPage.trades({ chain: 'base', token: TOKEN });
    assert.deepEqual(tr.trades, []);
    assert.match(tr.not_checked, /no pool/);
    assert.match((await tokenPage.candles({ chain: 'base', token: TOKEN })).not_checked, /no pool for it yet/);
    dexscreener.market = m;
    launchpads.identify = async () => ({ launchpad: null });
  });

  await t.test('an AgentToken by its code: the Virtuals notice shows even when the launchpads couldn\'t be read', async () => {
    const vc = require('../src/trade/virtualsControls');
    const savedAgent = vc.isAgentToken;
    try {
      launchpads.identify = async () => { throw new Error('eth_call on base: every endpoint failed (timeout)'); };
      vc.isAgentToken = async () => true;
      fresh();
      const p = await tokenPage.page({ chain: 'base', token: TOKEN });
      assert.equal(p.launchpad.id, 'virtuals', 'the coin\'s own code answered: the notice shows');
      assert.match(p.launchpad.source, /AgentToken/);
      vc.isAgentToken = async () => false;
      fresh();
      const q = await tokenPage.page({ chain: 'base', token: TOKEN });
      assert.match(q.launchpad.not_checked, /launchpads couldn't be read/, 'not an AgentToken, launchpads unread: says so');
    } finally { vc.isAgentToken = savedAgent; launchpads.identify = async () => ({ launchpad: null }); } // savedAgent: this test's own stub
  });

  await t.test('a source that couldn\'t be read says why; the rest of the page stands', async () => {
    fresh();
    const gp = tokenSignals.goplusReport;
    tokenSignals.goplusReport = async () => { throw new Error('GoPlus: 503'); };
    mc.multicall = async () => [{ ok: false }, { ok: true, value: [1000n] }];
    const p = await tokenPage.page({ chain: 'base', token: TOKEN });
    assert.match(p.holders.not_checked, /GoPlus couldn't be read: GoPlus: 503/);
    assert.match(p.creator.not_checked, /doesn't name a creator|couldn't be read/);
    assert.match(p.flags.not_checked, /503/);
    assert.equal(p.market.price_usd, 0.00074, 'the market still shows');
    tokenSignals.goplusReport = gp;
    fresh();
    const q = await tokenPage.page({ chain: 'base', token: TOKEN });
    assert.match(q.creator.not_checked, /couldn't be read from Base: the token didn't answer/);
    assert.equal(q.creator.address, CREATOR);
    mc.multicall = async (_c, calls) => calls.map(c => ({ ok: true, value: [c.fn === 'balanceOf' ? creatorBalance : 1000n] }));
  });

  await t.test('trades: buys and sells as seen from the token, though it is the pool\'s quote side; cached 15 seconds', async () => {
    fresh();
    let calls = 0;
    axios.get = async url => {
      calls++;
      assert.equal(url, `https://api.geckoterminal.com/api/v2/networks/base/pools/${POOL}/trades`);
      return { data: { data: [
        { attributes: { block_timestamp: '2026-11-13T19:12:06Z', kind: 'sell', from_token_address: WETH, to_token_address: TOKEN, from_token_amount: '0.01', to_token_amount: '25000', price_from_in_usd: '1948', price_to_in_usd: '0.00078', volume_in_usd: '19.48', tx_from_address: '0xAa' + 'a'.repeat(38), tx_hash: '0x' + '1'.repeat(64) } },
        { attributes: { block_timestamp: '2026-11-13T19:11:00Z', kind: 'buy', from_token_address: TOKEN, to_token_address: WETH, from_token_amount: '1000', to_token_amount: '0.0004', price_from_in_usd: '0.00077', price_to_in_usd: '1948', volume_in_usd: '0.77', tx_from_address: '0x' + 'b'.repeat(40), tx_hash: '0x' + '2'.repeat(64) } },
        { attributes: { block_timestamp: '2026-11-13T19:10:00Z', kind: 'buy', from_token_address: WETH, to_token_address: '0x' + '99'.repeat(20), volume_in_usd: '5' } },
      ] } };
    };
    const r = await tokenPage.trades({ chain: 'base', token: TOKEN });
    assert.deepEqual(r.trades.map(x => [x.side, x.tokens, x.usd, x.price_usd]), [['buy', 25000, 19.48, 0.00078], ['sell', 1000, 0.77, 0.00077]], 'GeckoTerminal\'s "sell" of the pool\'s base is a buy of this token');
    assert.equal(r.trades[0].wallet, '0xaa' + 'a'.repeat(38));
    assert.match(r.source, /GeckoTerminal/);
    await tokenPage.trades({ chain: 'base', token: TOKEN });
    assert.equal(calls, 1, 'cached');
  });

  await t.test('candles: in dollars for this token, oldest first; GeckoTerminal busy is said, not hidden', async () => {
    fresh();
    let asked = null;
    axios.get = async (url, { params }) => {
      asked = { url, params };
      return { data: { data: { attributes: { ohlcv_list: [[1794597000, 2, 3, 1, 2.5, 10], [1794596700, 1, 2, 0.5, 2, 5], [1794596400, 'x', 1, 1, 1, 1]] } } } };
    };
    const c = await tokenPage.candles({ chain: 'base', token: TOKEN, size: '5m' });
    assert.equal(asked.url, `https://api.geckoterminal.com/api/v2/networks/base/pools/${POOL}/ohlcv/minute`);
    assert.deepEqual(asked.params, { aggregate: 5, limit: 144, currency: 'usd', token: TOKEN });
    assert.deepEqual(c.candles.map(r => r[0]), [1794596700, 1794597000], 'oldest first; a malformed row dropped');
    await tokenPage.candles({ chain: 'base', token: TOKEN, size: '1m' });
    assert.deepEqual(asked.params, { aggregate: 1, limit: 180, currency: 'usd', token: TOKEN }, '1-minute candles: the last 3 hours');
    await assert.rejects(tokenPage.candles({ chain: 'base', token: TOKEN, size: '1w' }), /size must be one of: 1m, 5m, 1h, 1d/);

    fresh();
    axios.get = async () => { throw Object.assign(new Error('Request failed with status code 429'), { response: { status: 429 } }); };
    const busy = await tokenPage.candles({ chain: 'base', token: TOKEN, size: '1h' });
    assert.deepEqual(busy.candles, []);
    assert.match(busy.not_checked, /GeckoTerminal couldn't be read: it's busy \(free plan limit\); try again in a minute/);
    assert.equal(cache._memGet(`gt:candles:base:${POOL}:${TOKEN}:1h`), undefined, 'a failure isn\'t cached');
  });

  await t.test('refused: a chain it doesn\'t cover, or not an address', async () => {
    await assert.rejects(tokenPage.page({ chain: 'polygon', token: TOKEN }), e => e instanceof tokenPage.TokenPageRefused && /chain must be one of: base, ethereum, arbitrum, bsc, solana/.test(e.message));
    await assert.rejects(tokenPage.page({ chain: 'constructor', token: TOKEN }), /chain must be one of/, 'an inherited name isn\'t a chain');
    await assert.rejects(tokenPage.page({ chain: 'base', token: 'nope' }), /token must be a contract address/);
    await assert.rejects(tokenPage.page({ chain: 'solana', token: TOKEN }), /token must be a Solana mint address/);
  });

  await t.test('Solana: the mint and pool kept as given (base58 is case-sensitive); holders from Solana RPC, each by its owner', async () => {
    fresh();
    const MINT = 'So1anaMintAbCdEfGhJkLmNpQrStUvWxYz123456789';
    const SOLPOOL = 'PooLAbCdEfGhJkLmNpQrStUvWxYz123456789abcdef';
    const WSOL = 'So11111111111111111111111111111111111111112';
    const savedRpc = rpc.solanaRpc;
    t.after(() => { rpc.solanaRpc = savedRpc; });
    dexscreener.market = async (chain, token) => {
      assert.equal(chain, 'solana'); assert.equal(token, MINT, 'asked with the mint as given');
      return { source: 'DexScreener', pairs: 1, price_usd: 0.0021, liquidity_usd_total: 50000, main_pair: { dex: 'pumpswap', address: SOLPOOL, quote: 'SOL' }, token_name: 'Sol Coin', token_symbol: 'SOLC', links: [{ label: 'Website', url: 'https://sol.example/' }] };
    };
    tokenSignals.goplusReport = async () => { throw new Error('GoPlus isn\'t asked about a Solana token'); };
    launchpads.identify = async () => { throw new Error('the EVM launchpads aren\'t asked'); };
    goplus.phishingSite = async () => ({ phishing: false });
    // Real addresses: a program address (off the ed25519 curve) and keys (on it), as the page tells them apart by that.
    const PDA = '7cogN2h8NCWHcfPdWvpo5FMg61jefi8LLwHop3fk3p9y';
    const WALLET = 'DE5ce6CFBcaqGnRwmSNs8NCzCRBgCmuBNU6hKwgpkfnG';
    const OWNED = 'EApsWRH4RrSsZURC9GVQYfifV6btgaMHMwrfKDQHu3Ac'; // a key whose account another program owns
    const EMPTY = '29HLYR7h5Ay7s8GMwGLN6gD2DXKASmZ7A9CiRyzSmTuu'; // a key with no account yet (no SOL)
    const asked = [];
    const looked = [];
    rpc.solanaRpc = async (method, params) => {
      asked.push(method);
      if (method === 'getTokenLargestAccounts') return { value: [['acct1', '400'], ['acct2', '300'], ['acct3', '200'], ['acct4', '50'], ['acct5', '30'], ['acct6', '15'], ['acct7', '5']].map(([address, amount]) => ({ address, amount })) };
      if (method === 'getTokenSupply') return { value: { amount: '1000', decimals: 6 } };
      if (method === 'getMultipleAccounts' && params[0][0] === 'acct1') {
        return { value: [...[SOLPOOL, '1nc1nerator11111111111111111111111111111111', PDA, WALLET, OWNED, EMPTY].map(owner => ({ data: { parsed: { info: { owner } } } })), null] };
      }
      if (method === 'getMultipleAccounts') {
        looked.push(params[0]);
        const rec = { [WALLET]: { owner: '11111111111111111111111111111111' }, [OWNED]: { owner: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P' }, [SOLPOOL]: { owner: 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA' } };
        return { value: params[0].map(a => rec[a] || null) };
      }
      throw new Error(`unexpected ${method}`);
    };
    const p = await tokenPage.page({ chain: 'SOLANA', token: MINT });
    assert.equal(p.chain, 'solana'); assert.equal(p.chain_name, 'Solana'); assert.equal(p.token, MINT);
    assert.equal(p.pool.address, SOLPOOL, 'the pool as DexScreener gave it, not lowercased');
    assert.equal(p.market.price_usd, 0.0021);
    assert.deepEqual(p.holders.top.map(h => [h.address, h.kind, h.pct]), [[SOLPOOL, 'pool', 40], ['1nc1nerator11111111111111111111111111111111', 'burn', 30],
      [PDA, 'contract', 20], [WALLET, 'wallet', 5], [OWNED, 'contract', 3], [EMPTY, 'wallet', 1.5], ['acct7', 'unknown', 0.5]]);
    assert.equal(p.holders.top10_people_pct, 6.5, 'only wallets count: a key with no account yet is one, a program address never');
    assert.equal(p.holders.top10_unknown_pct, 0.5, 'an account whose owner couldn\'t be read is counted as neither, and given beside');
    assert.match(p.holders.top[6].tag, /couldn't be read/);
    assert.match(p.holders.note, /marked unknown/);
    assert.deepEqual(looked, [[WALLET, OWNED, EMPTY]], 'only keys are looked up: not the pool, the burn address or a program address');
    assert.match(p.holders.source, /Solana RPC/);
    assert.match(p.creator.not_checked, /not read for Solana tokens yet/);
    assert.equal(p.launchpad, null);
    assert.match(p.flags.not_checked, /Solana/);
    assert.equal(p.links.list[0].host, 'sol.example');
    await tokenPage.page({ chain: 'solana', token: MINT });
    assert.equal(asked.filter(m => m === 'getTokenLargestAccounts').length, 1, 'holders cached');
    // The labels are the pool's the page names: a new main pool is a new read, never the old pool's labels.
    const NEWPOOL = 'NewPooLAbCdEfGhJkLmNpQrStUvWxYz123456789abc';
    const was = dexscreener.market;
    dexscreener.market = async () => ({ ...(await was('solana', MINT)), main_pair: { dex: 'raydium', address: NEWPOOL, quote: 'SOL' } });
    cache._memory.delete(`launches:market:solana:${MINT}`);
    const moved = await tokenPage.page({ chain: 'solana', token: MINT });
    assert.equal(asked.filter(m => m === 'getTokenLargestAccounts').length, 2, 'read again for the new pool');
    assert.equal(moved.pool.address, NEWPOOL);
    assert.equal(moved.holders.top[0].kind, 'contract', 'the old pool is now just another program\'s account');
    dexscreener.market = was;
    cache._memory.delete(`launches:market:solana:${MINT}`);

    let call = null;
    axios.get = async (url, opts) => {
      call = { url, params: opts?.params };
      if (url.endsWith('/trades')) return { data: { data: [
        { attributes: { block_timestamp: '2026-12-24T19:12:06Z', from_token_address: WSOL, to_token_address: MINT, to_token_amount: '1000', price_to_in_usd: '0.0021', volume_in_usd: '2.1', tx_from_address: WALLET, tx_hash: '5sig' } },
        { attributes: { block_timestamp: '2026-12-24T19:11:00Z', from_token_address: WSOL, to_token_address: MINT.toLowerCase(), to_token_amount: '1', volume_in_usd: '1' } },
      ] } };
      return { data: { data: { attributes: { ohlcv_list: [[1798140000, 1, 2, 0.5, 1.5, 9]] } } } };
    };
    const tr = await tokenPage.trades({ chain: 'solana', token: MINT });
    assert.equal(call.url, `https://api.geckoterminal.com/api/v2/networks/solana/pools/${SOLPOOL}/trades`);
    assert.deepEqual(tr.trades.map(x => [x.side, x.tokens, x.wallet]), [['buy', 1000, WALLET]], 'a different-case address is another token');
    assert.equal(tr.pool, SOLPOOL);
    const c = await tokenPage.candles({ chain: 'solana', token: MINT, size: '1m' });
    assert.equal(call.url, `https://api.geckoterminal.com/api/v2/networks/solana/pools/${SOLPOOL}/ohlcv/minute`);
    assert.equal(call.params.token, MINT, 'the mint as given');
    assert.deepEqual(c.candles, [[1798140000, 1, 2, 0.5, 1.5, 9]]);
    assert.equal(c.pool, SOLPOOL);
  });

  await t.test('token pages\' reads a minute are capped: over a cap, the last answer read again, marked; with none, why', async () => {
    fresh();
    const MINT = 'So1anaMintAbCdEfGhJkLmNpQrStUvWxYz123456789';
    const OTHER = 'MintTwoAbCdEfGhJkLmNpQrStUvWxYz123456789abc';
    const SOLPOOL = 'PooLAbCdEfGhJkLmNpQrStUvWxYz123456789abcdef';
    const saved = { rpc: rpc.solanaRpc, flags: tokenSignals.flags, gtCap: env.tokenGtReadsPerMinute, holderCap: env.tokenSolanaHolderReadsPerMinute };
    t.after(() => { rpc.solanaRpc = saved.rpc; tokenSignals.flags = saved.flags; env.tokenGtReadsPerMinute = saved.gtCap; env.tokenSolanaHolderReadsPerMinute = saved.holderCap; });
    env.tokenGtReadsPerMinute = 1;
    env.tokenSolanaHolderReadsPerMinute = 1;
    dexscreener.market = async () => ({ source: 'DexScreener', pairs: 1, price_usd: 1, main_pair: { dex: 'pumpswap', address: SOLPOOL, quote: 'SOL' }, links: [] });
    tokenSignals.flags = async () => ({ not_checked: 'not for Solana' });
    let rpcCalls = 0;
    rpc.solanaRpc = async method => {
      rpcCalls++;
      if (method === 'getTokenLargestAccounts') return { value: [{ address: 'acct1', amount: '10' }] };
      if (method === 'getTokenSupply') return { value: { amount: '100' } };
      return { value: [{ data: { parsed: { info: { owner: SOLPOOL } } } }] };
    };
    const first = await tokenPage.page({ chain: 'solana', token: MINT });
    assert.equal(first.holders.top[0].kind, 'pool');
    cache._memory.clear(); // as if the 5 minutes were up
    const before = rpcCalls;
    const again = await tokenPage.page({ chain: 'solana', token: MINT });
    assert.equal(rpcCalls, before, 'over the cap, Solana RPC isn\'t asked');
    assert.equal(again.holders.stale, true);
    assert.deepEqual(again.holders.top, first.holders.top, 'the last holders read');
    assert.match(again.holders.stale_why, /as many holder lists a minute/);
    const none = await tokenPage.page({ chain: 'solana', token: OTHER });
    assert.match(none.holders.not_checked, /as many holder lists a minute as it allows for token pages.*try again in a minute/);

    let gtCalls = 0;
    axios.get = async () => { gtCalls++; return { data: { data: { attributes: { ohlcv_list: [[1798140000, 1, 2, 0.5, 1.5, 9]] } } } }; };
    const c1 = await tokenPage.candles({ chain: 'solana', token: MINT, size: '1h' });
    assert.equal(c1.candles.length, 1); assert.equal(c1.stale, undefined);
    cache._memory.clear();
    const c2 = await tokenPage.candles({ chain: 'solana', token: MINT, size: '1h' });
    assert.equal(gtCalls, 1, 'over the cap, GeckoTerminal isn\'t asked');
    assert.equal(c2.stale, true); assert.deepEqual(c2.candles, c1.candles);
    assert.match(c2.stale_why, /GeckoTerminal/);
    const t2 = await tokenPage.trades({ chain: 'solana', token: MINT });
    assert.deepEqual(t2.trades, []); assert.match(t2.not_checked, /as many pools' trades and prices from GeckoTerminal a minute.*try again in a minute/);
    tokenPage._reset(); // a minute later
    cache._memory.clear();
    const c3 = await tokenPage.candles({ chain: 'solana', token: MINT, size: '1h' });
    assert.equal(gtCalls, 2); assert.equal(c3.stale, undefined);
  });

  await t.test('the page and its API over HTTP: served, not indexed; a bad request is a 400', async () => {
    const { createApp } = require('../src/app');
    const server = createApp().listen(0);
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}`;
    const html = await (await fetch(`${base}/token?chain=base&token=${TOKEN}`)).text();
    assert.match(html, /<meta name="robots" content="noindex">/);
    assert.match(html, /<script src="\/b\/[a-z0-9]+\/token\.js">/);
    assert.match(html, /aria-current="page">Launches/, 'the menu marks Launches');
    const bad = await fetch(`${base}/v1/tokens/solana/${TOKEN}/page`);
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, 'refused');
    const sitemap = await (await fetch(`${base}/sitemap.xml`)).text();
    assert.doesNotMatch(sitemap, /\/token(\?|<)/, 'not in the sitemap');
  });
});
