/**
 * End-to-end against a real Postgres and a fake Base RPC node.
 * Runs only when TEST_DATABASE_URL is set (it drops and recreates the schema):
 *   TEST_DATABASE_URL=postgres://user:pass@localhost/rektbull_test npm test
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
const MNEMONIC = ethers.Mnemonic.fromPhrase('test test test test test test test test test test test junk');
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

// A fake Base node: serves whatever logs and receipts the test puts here.
const chain = { block: 1000, logs: [], receipts: {} };
function fakeRpc() {
  return http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const { method, params, id } = JSON.parse(body);
      let result = null;
      if (method === 'eth_blockNumber') result = ethers.toQuantity(chain.block);
      if (method === 'eth_getLogs') {
        const f = params[0];
        result = chain.logs.filter(l => Number(l.blockNumber) >= Number(f.fromBlock) && Number(l.blockNumber) <= Number(f.toBlock) && l.address === f.address);
      }
      if (method === 'eth_getTransactionReceipt') result = chain.receipts[params[0]] || null;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
}

const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));

test('RektBull end to end', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const rpc = fakeRpc();
  const rpcPort = await listen(rpc);
  Object.assign(process.env, {
    DATABASE_URL: DB,
    JWT_SECRET: 'test-secret',
    CRYPTO_DEPOSIT_XPUB: ethers.HDNodeWallet.fromMnemonic(MNEMONIC, "m/44'/60'/0'/0").neuter().extendedKey,
    PAYMENT_CHAINS: 'base',
    RPC_URLS_BASE: `http://127.0.0.1:${rpcPort}`,
    ANTHROPIC_API_KEY: '',
    NEW_WALLET_CHECK_CHAINS: 'base', // the fake Base node: no history read, so the full allowance
  });

  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();

  const express = require('express');
  require('express-async-errors');
  const { createApp, errorHandler } = require('../src/app');
  const { optionalAuth } = require('../src/middleware/auth');
  const { paidRoute } = require('../src/payments/gate');
  const credits = require('../src/payments/credits');
  const watcher = require('../src/payments/watcher');

  // The real app, plus two test routes behind the real payment gate.
  const app = express();
  app.use(express.json());
  app.use(optionalAuth);
  let calls = 0;
  app.post('/test/quick', paidRoute('token_quick_check', { validate: () => ({ ok: true }), run: async () => ({ done: ++calls }) }));
  app.post('/test/quick-fails', paidRoute('token_quick_check', { validate: () => ({ ok: true }), run: async () => { throw new Error('provider down'); } }));
  // A report's AI cost reaches the gate the way src/ai/claude.js reports it: $0.50 when written, nothing when cached.
  const aiAllowance = require('../src/payments/aiAllowance');
  // The report is free and paused by default (the owner, 22 November 2026); these tests price it at $3 and switch it
  // on, to test the paid path an admin can put back.
  await require('../src/admin/settings').set('price:token_report', { price_cents: 300 }, { wallet: '0xadmin', action: 'price', reason: 'test the paid path' });
  await require('../src/admin/services').set('token_report', false, { wallet: '0xadmin', reason: 'test the paid path' });
  app.post('/test/report', paidRoute('token_report', { validate: () => ({ ok: true }), run: async () => { aiAllowance.add(0.5); return { done: true }; } }));
  app.post('/test/report-cached', paidRoute('token_report', { validate: () => ({ ok: true }), run: async () => ({ done: true, cached: true }) }));
  app.post('/test/report-fails', paidRoute('token_report', { validate: () => ({ ok: true }), run: async () => { aiAllowance.add(0.5); throw new Error('Claude refused'); } }));
  app.use('/test', errorHandler);
  app.use(createApp());
  const server = http.createServer(app);
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => { server.close(); rpc.close(); await db.getPool().end(); });

  let token = null;
  const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };

  // ── The pages ──
  for (const page of ['/', '/safety', '/trade']) {
    const r = await fetch(base + page);
    assert.equal(r.status, 200, page);
    const html = await r.text();
    assert.match(html, /<nav class="nav"/);
    const marked = page === '/' ? '<a class="logo" href="/" aria-current="page"' : `<a href="${page}" aria-current="page">`; // home: the logo (the menu has no Home link)
    assert.ok(html.includes(marked), `${page}: the shared header marks this page`);
    assert.match(html, /<footer class="site">/);
    assert.ok(!html.includes('<!--#'), `${page}: every placeholder is filled`);
  }
  const prefix = (await (await fetch(base + '/')).text()).match(/href="(\/b\/[a-z0-9]+)\/site\.css"/)[1];
  const font = await fetch(`${base}${prefix}/fonts/bricolage.woff2`);
  assert.equal(font.status, 200);
  assert.match(font.headers.get('cache-control'), /immutable/);
  assert.equal((await fetch(`${base}${prefix}/fonts/nope.woff2`)).status, 404);
  assert.ok((await call('GET', '/v1/tokens/chains')).body.chains.includes('base'));

  // ── Sign in with a wallet ──
  const wallet = ethers.Wallet.createRandom();
  const nonce = await call('POST', '/v1/auth/nonce', { address: wallet.address, chain_id: 8453 });
  assert.equal(nonce.status, 200);
  const wrong = await call('POST', '/v1/auth/verify', { challenge_id: nonce.body.challenge_id, signature: await ethers.Wallet.createRandom().signMessage(nonce.body.message) });
  assert.equal(wrong.status, 401, 'another wallet\'s signature is refused');
  const ok = await call('POST', '/v1/auth/verify', { challenge_id: nonce.body.challenge_id, signature: await wallet.signMessage(nonce.body.message) });
  assert.equal(ok.status, 200);
  token = ok.body.token;
  const replay = await call('POST', '/v1/auth/verify', { challenge_id: nonce.body.challenge_id, signature: await wallet.signMessage(nonce.body.message) });
  assert.equal(replay.status, 401, 'a sign-in request works once');
  const accountId = ok.body.account.id;

  // ── Free points (30 a month; a quick check costs 1), then 402 ──
  const pts = () => call('GET', '/v1/me').then(r => r.body.points);
  assert.equal((await pts()).allowance, 30);
  assert.equal((await pts()).left, 30);
  for (let i = 0; i < 20; i++) assert.equal((await call('POST', '/test/quick')).body.run.paid_with, 'points');
  assert.equal((await call('POST', '/test/quick')).status, 402, 'at most 20 point-paid runs a day from one IP address');
  await db.query("DELETE FROM free_usage WHERE product = 'points_ip'"); // a new day for the IP cap
  for (let i = 0; i < 10; i++) assert.equal((await call('POST', '/test/quick')).body.run.paid_with, 'points');
  assert.equal((await pts()).left, 0);
  const noMoney = await call('POST', '/test/quick');
  assert.equal(noMoney.status, 402);
  assert.equal(noMoney.body.credits_balance_cents, 0);
  assert.match(noMoney.body.pay_with.credits, /POST \/v1\/invoices/);
  assert.match(noMoney.body.pay_with.points, /free points are used up/);
  assert.match(noMoney.body.pay_with.safety_pro, /pro_30d/);

  // ── Credits, and refunds when a run fails ──
  await credits.add(accountId, 100, 'adjustment', 'test:grant');
  assert.equal(await credits.add(accountId, 100, 'adjustment', 'test:grant'), false, 'the same ref is never written twice');
  assert.equal((await call('POST', '/test/quick')).body.run.paid_with, 'credits');
  assert.equal(await credits.balance(accountId), 75);
  assert.equal((await call('POST', '/test/quick-fails')).status, 500);
  assert.equal(await credits.balance(accountId), 75, 'a failed run is refunded');
  assert.equal((await pts()).left, 0, 'a refunded credit run gives back credits, not points');
  assert.equal((await call('POST', '/test/report')).status, 402, 'a $3 report needs more than 75 cents');

  // ── Report is refused before charging when AI isn't configured ──
  const report = await call('POST', '/v1/tokens/report', { chain: 'base', token_address: USDC_BASE });
  assert.equal(report.status, 400);
  assert.equal(await credits.balance(accountId), 75);

  // ── Top up for a pass with USDC on Base, through the watcher ──
  const inv = await call('POST', '/v1/invoices', { chain: 'base', token: 'USDC', product: 'pro_30d' });
  assert.equal(inv.status, 201);
  assert.equal(inv.body.amount_cents, 900);
  const depositTo = inv.body.send.to;
  assert.equal(depositTo, ethers.HDNodeWallet.fromMnemonic(MNEMONIC, "m/44'/60'/0'/0/1").address.toLowerCase(), 'first account gets child 1');

  const log = {
    address: USDC_BASE,
    topics: [watcher.TRANSFER, watcher.padTopic(wallet.address), watcher.padTopic(depositTo)],
    data: ethers.toBeHex(9000000n, 32), // 9 USDC
    transactionHash: '0x' + 'ab'.repeat(32), logIndex: '0x0', blockNumber: ethers.toQuantity(1001),
  };
  chain.block = 1001;
  chain.logs.push(log);
  chain.receipts[log.transactionHash] = { status: '0x1', logs: [log] };

  await watcher.tick();
  assert.equal(await credits.balance(accountId), 75, 'not credited before 12 confirmations');
  chain.block = 1013;
  await watcher.tick();
  await watcher.tick(); // a second pass must not credit it again
  const me = await call('GET', '/v1/me');
  assert.equal(me.body.credits_cents, 75, '900 deposited, 900 spent on the pass');
  assert.equal(me.body.passes[0].product, 'pro_30d');
  assert.equal((await call('GET', `/v1/invoices/${inv.body.id}`)).body.status, 'paid');
  assert.equal((await call('POST', '/test/quick')).body.run.paid_with, 'pass');
  // Safety Pro's AI allowance: $2 every 30 days, counted at each run's real AI cost, shown as a percentage left.
  let ai = (await call('GET', '/v1/me')).body.ai_allowance;
  assert.equal(ai.left_pct, 100);
  assert.ok(Date.parse(ai.resets_at) - Date.now() > 29 * 86400000, 'resets 30 days from the pass\'s start');
  assert.equal((await call('POST', '/test/report')).body.run.paid_with, 'pass');
  ai = (await call('GET', '/v1/me')).body.ai_allowance;
  assert.deepEqual([ai.left_pct, ai.used_pct, ai.used_usd], [75, 25, 0.5], 'a $0.50 run uses 25%');
  for (let i = 0; i < 5; i++) assert.equal((await call('POST', '/test/report-cached')).body.run.paid_with, 'pass');
  assert.equal((await call('GET', '/v1/me')).body.ai_allowance.left_pct, 75, 'cached answers use none of it');
  assert.equal((await call('POST', '/test/report-fails')).status, 500);
  assert.equal((await call('GET', '/v1/me')).body.ai_allowance.left_pct, 75, 'a failed run is never counted');
  for (let i = 0; i < 3; i++) assert.equal((await call('POST', '/test/report')).body.run.paid_with, 'pass');
  assert.equal((await call('GET', '/v1/me')).body.ai_allowance.left_pct, 0);
  assert.equal((await call('POST', '/test/report')).status, 402, 'used up: a report needs credits ($3, and there are 75 cents)');

  // An AI top-up: bought with credits, used once the 30-day allowance is gone, at each run's real AI cost.
  const short = await call('POST', '/v1/ai/topups', { amount_usd: 5, pay_with: 'credits' });
  assert.equal(short.status, 402); assert.equal(short.body.error, 'insufficient_credits');
  assert.equal((await call('POST', '/v1/ai/topups', { amount_usd: 7, pay_with: 'credits' })).status, 400, 'only the listed sizes');
  await require('../src/payments/credits').add(accountId, 500, 'test', 'test:topup-credits');
  const bought = await call('POST', '/v1/ai/topups', { amount_usd: 5, pay_with: 'credits' });
  assert.equal(bought.status, 201); assert.equal(bought.body.balance_usd, 5);
  assert.equal((await call('GET', '/v1/credits')).body.balance_cents, 75, '$5 of credits paid for it');
  assert.equal((await call('POST', '/test/report')).body.run.paid_with, 'pass', 'the top-up pays once the allowance is gone');
  ai = (await call('GET', '/v1/me')).body.ai_allowance;
  assert.equal(ai.topup_usd, 4.5, 'at the run\'s real AI cost: $0.50');
  assert.deepEqual(ai.topup_sizes_usd, [5, 20, 50]);
  assert.equal((await call('POST', '/v1/ai/topups', { amount_usd: 5, pay_with: 'points' })).status, 402, 'no RektBull Points yet');
  const { rows: costs } = await db.query(`SELECT ai_cost_usd::float AS c FROM runs WHERE product = 'token_report' AND status = 'succeeded' AND ai_cost_usd IS NOT NULL`);
  assert.deepEqual(costs.map(r => r.c), [0.5, 0.5, 0.5, 0.5, 0.5], 'each run\'s AI cost is kept');
  assert.equal((await call('GET', '/v1/me')).body.passes[0].title, 'Safety Pro, 30 days');

  // ── A reorged deposit is never credited ──
  const ghost = { ...log, transactionHash: '0x' + 'cd'.repeat(32), blockNumber: ethers.toQuantity(1014) };
  chain.block = 1014;
  chain.logs.push(ghost);
  await watcher.tick();
  chain.block = 1030; // confirmed depth, but the receipt is gone
  await watcher.tick();
  const { rows } = await db.query('SELECT status FROM deposits WHERE tx_hash = $1', [ghost.transactionHash]);
  assert.equal(rows[0].status, 'reorged');
  assert.equal(await credits.balance(accountId), 75);
});
