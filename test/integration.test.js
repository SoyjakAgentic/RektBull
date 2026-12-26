/**
 * End-to-end against a real Postgres and a fake Base RPC node: the pages, signing in with a wallet, and no way left
 * to pay RektBull but the fees on what goes through.
 * Runs only when TEST_DATABASE_URL is set (it drops and recreates the schema):
 *   TEST_DATABASE_URL=postgres://user:pass@localhost/rektbull_test npm test
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;

// A fake Base node: an empty chain.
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
    RPC_URLS_BASE: `http://127.0.0.1:${rpcPort}`,
    ANTHROPIC_API_KEY: '',
  });

  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();

  const { createApp } = require('../src/app');
  const app = createApp();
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

  const me = await call('GET', '/v1/me');
  assert.equal(me.body.account.id, accountId);
  for (const gone of ['credits_cents', 'passes', 'points', 'ai_allowance']) assert.equal(me.body[gone], undefined, `no ${gone}: nothing is sold`);

  // ── Nothing to buy: the payment routes are gone ──
  for (const [method, path] of [['POST', '/v1/invoices'], ['GET', '/v1/credits'], ['POST', '/v1/ai/topups'], ['GET', '/v1/payment-methods'], ['POST', '/v1/checkout/nowpayments'], ['POST', '/v1/tokens/report'], ['POST', '/v1/tokens/quick-check']]) {
    assert.equal((await call(method, path, method === 'GET' ? undefined : {})).status, 404, `${method} ${path}`);
  }
  const catalog = (await call('GET', '/v1/catalog')).body;
  assert.deepEqual(catalog.products.map(p => p.id).sort(), ['airdrop_claim', 'polymarket_profit'], 'only fees');
});
