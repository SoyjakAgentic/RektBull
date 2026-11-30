/**
 * The origin lock behind Cloudflare (middleware/origin.js): with ORIGIN_SECRET set, only requests carrying it are
 * served, and only then is the visitor's address read from CLIENT_IP_HEADER; the region panel warns when a proxy's
 * country header is trusted without the lock; the Worker (deploy/cloudflare/worker.js) drops any copy of its headers
 * a visitor sent. And the deposit address's QR code.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const fresh = vars => {
  for (const k of ['ORIGIN_SECRET', 'ORIGIN_SECRET_HEADER', 'CLIENT_IP_HEADER', 'GEO_COUNTRY_HEADER', 'DATABASE_URL']) delete process.env[k];
  Object.assign(process.env, vars);
  for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];
};
const listen = app => new Promise(r => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });

test('the origin lock: refused without the secret; the visitor\'s address only with it', async t => {
  const express = require('express');
  const probe = () => {
    const { originLock } = require('../src/middleware/origin');
    const app = express();
    app.set('trust proxy', 1);
    app.use(originLock);
    app.get('/ip', (req, res) => res.json({ ip: req.ip }));
    return listen(app);
  };

  // No lock: everything passes, and the client-IP header is ignored (anyone could send it).
  fresh({ CLIENT_IP_HEADER: 'X-Client-IP' });
  let s = await probe();
  let base = `http://127.0.0.1:${s.address().port}`;
  let r = await fetch(base + '/ip', { headers: { 'x-client-ip': '203.0.113.9' } });
  assert.equal(r.status, 200);
  assert.notEqual((await r.json()).ip, '203.0.113.9', 'not trusted without the lock');
  s.close();

  // The lock on.
  fresh({ ORIGIN_SECRET: 's3cret-value', CLIENT_IP_HEADER: 'X-Client-IP' });
  s = await probe();
  base = `http://127.0.0.1:${s.address().port}`;
  t.after(() => s.close());
  r = await fetch(base + '/ip');
  assert.equal(r.status, 403);
  assert.equal(await r.text(), 'Open RektBull at its own address.');
  assert.equal((await fetch(base + '/ip', { headers: { 'x-origin-secret': 's3cret-valuX' } })).status, 403, 'a wrong secret');
  assert.equal((await fetch(base + '/ip', { headers: { 'x-origin-secret': 's3cret' } })).status, 403, 'a prefix of it');
  r = await fetch(base + '/ip', { headers: { 'x-origin-secret': 's3cret-value', 'x-client-ip': '203.0.113.9' } });
  assert.deepEqual([r.status, (await r.json()).ip], [200, '203.0.113.9'], 'the visitor\'s own address');
  r = await fetch(base + '/ip', { headers: { 'x-origin-secret': 's3cret-value', 'x-client-ip': 'not an ip' } });
  assert.notEqual((await r.json()).ip, 'not an ip', 'only an IP address is taken');
});

test('the whole app behind the lock, the region warning, and the QR code', async t => {
  fresh({ ORIGIN_SECRET: 'abc123', GEO_COUNTRY_HEADER: 'X-Client-Country' });
  let app = require('../src/app').createApp();
  let s = await listen(app);
  let base = `http://127.0.0.1:${s.address().port}`;
  assert.equal((await fetch(base + '/')).status, 403, 'the run.app address alone');
  assert.equal((await fetch(base + '/v1/catalog')).status, 403);
  assert.equal((await fetch(base + '/v1/catalog', { headers: { 'x-origin-secret': 'abc123' } })).status, 200);
  assert.equal(require('../src/compliance/regions').adminList({ get: () => '' }).warning, null, 'locked: no warning');
  s.close();

  // A proxy's country header trusted without the lock: the panel says so. Google's load balancer's isn't warned about.
  fresh({ GEO_COUNTRY_HEADER: 'X-Client-Country' });
  assert.match(require('../src/compliance/regions').adminList({ get: () => '' }).warning, /ORIGIN_SECRET isn't set: anyone who finds the service's own run.app address can send their own X-Client-Country/);
  fresh({ GEO_COUNTRY_HEADER: 'X-Client-Geo-Location' });
  assert.equal(require('../src/compliance/regions').adminList({ get: () => '' }).warning, null);

  // The deposit address's QR code: an address only.
  fresh({});
  app = require('../src/app').createApp();
  s = await listen(app);
  base = `http://127.0.0.1:${s.address().port}`;
  t.after(() => s.close());
  const addr = '0x' + 'ab'.repeat(20);
  const qr = await fetch(`${base}/v1/qr.svg?address=${addr}`);
  assert.equal(qr.status, 200);
  assert.equal(qr.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
  assert.match(await qr.text(), /^<svg [^>]*viewBox="0 0 \d+ \d+"/);
  assert.equal((await fetch(`${base}/v1/qr.svg?address=hello`)).status, 400, 'nothing but an address');
});

test('the Worker drops a visitor\'s copies of its headers and adds its own', async () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'deploy', 'cloudflare', 'worker.js'), 'utf8');
  const mod = { exports: {} };
  // The Worker is an ES module; run it as one function here.
  new Function('module', src.replace('export default', 'module.exports ='))(mod);
  const sent = [];
  const realFetch = global.fetch;
  global.fetch = async (url, init) => { sent.push({ url, init }); return new Response('ok'); };
  try {
    const request = new Request('https://rektbull.com/v1/catalog?x=1', { headers: { 'x-origin-secret': 'guess', 'x-client-country': 'GB', 'x-client-ip': '1.1.1.1', 'cf-connecting-ip': '198.51.100.7' } });
    request.cf = { country: 'US', regionCode: 'NY' };
    const env = { ORIGIN_URL: 'https://rektbull-api-abc-uc.a.run.app', ORIGIN_SECRET: 'the-secret' };
    await mod.exports.fetch(request, env);
    const [{ url, init }] = sent;
    assert.equal(url, 'https://rektbull-api-abc-uc.a.run.app/v1/catalog?x=1');
    const h = init.headers;
    assert.deepEqual([h.get('x-origin-secret'), h.get('x-client-ip'), h.get('x-client-country'), h.get('x-client-region'), h.get('x-forwarded-host')],
      ['the-secret', '198.51.100.7', 'US', 'NY', 'rektbull.com']);
    assert.equal(init.redirect, 'manual');
    assert.equal((await mod.exports.fetch(request, {})).status, 503, 'not set up: refuses rather than forwarding without the secret');
  } finally { global.fetch = realFetch; }
});
