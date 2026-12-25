/**
 * The hosting split (docs/SIGNING_GUARD.md, "Hosting"; src/pages/site.js): the site built once, every script and the
 * stylesheet under one build's name, the signing guard's pins built from the committed public settings, a strict
 * policy on the pages and a sandbox on everything the API answers, the boot check, and the API serving no page or
 * script in production.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

Object.assign(process.env, { JWT_SECRET: 'test', NEW_WALLET_CHECK_CHAINS: '', DATABASE_URL: '' });
const env = require('../src/config/env');
const site = require('../src/pages/site');
const guardPins = require('../src/pages/guardPins');

const text = f => f.body.toString('utf8');

/** Every <script …>…</script…> in a page as [attributes, body], found by position rather than by a pattern (which an
 *  unusual end tag could slip past): each "<script" opening is visited, and its body runs to the next "</script". */
function scriptTags(html) {
  const lower = html.toLowerCase();
  const out = [];
  for (let at = lower.indexOf('<script'); at !== -1; at = lower.indexOf('<script', at + 1)) {
    const open = lower.indexOf('>', at);
    const close = lower.indexOf('</script', open);
    assert.ok(open !== -1 && close !== -1, 'every script tag is closed');
    out.push([html.slice(at + 7, open), html.slice(open + 1, close)]);
  }
  return out;
}

test('the build: pages name only their build\'s scripts and stylesheet, run no inline script, and leave no placeholder', () => {
  const built = site.build({ e: env, id: 'abc1234' });
  assert.equal(built.prefix, '/b/abc1234');
  const pages = [...built.files].filter(([, f]) => f.kind === 'page');
  assert.deepEqual(pages.map(([n]) => n).sort(), [...Object.keys(site.PAGES), ...Object.keys(site.OTHER)].map(r => (r === '/' ? 'index.html' : r === '/404' ? '404.html' : r.slice(1))).sort());
  for (const [name, f] of pages) {
    const html = text(f);
    assert.equal(f.cache, 'no-cache', name);
    assert.match(f.type, /^text\/html/, name);
    for (const [attrs, body] of scriptTags(html)) {
      if (/type="application\/ld\+json"/.test(attrs)) { JSON.parse(body); continue; }
      assert.equal(body.trim(), '', `${name}: no inline script`);
      const src = attrs.match(/src="([^"]+)"/)[1];
      if (name === 'tg' && src.startsWith('https://telegram.org/')) continue;
      assert.match(src, /^\/b\/abc1234\/[a-z0-9/.-]+\.js$/, `${name}: ${src}`);
      assert.ok(built.files.has(src.slice(1)), `${name}: ${src} is in the build`);
    }
    assert.ok(!/\son[a-z]+="/i.test(html), `${name}: no inline event handler`);
    for (const m of html.matchAll(/<link\b[^>]*href="([^"]+\.(?:css|woff2))"/g)) assert.match(m[1], /^\/b\/abc1234\//, `${name}: ${m[1]}`);
    for (const left of ['{{', '<!--#', '<!--svc', '<!--/svc', '<!--agent', '<!--/agent']) assert.ok(!html.includes(left), `${name}: ${left} left`);
    const csp = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
    assert.ok(csp, `${name}: carries its policy`);
    assert.match(csp[1], name === 'tg' ? /script-src 'self' https:\/\/telegram\.org;/ : /script-src 'self';/);
    assert.ok(html.indexOf(csp[0]) < html.indexOf('<script'), `${name}: the policy comes before any script`);
  }
  // The guard's pins are the settings' own, and the guard loads ethers from the same build.
  assert.equal(text(built.files.get('b/abc1234/guard-pins.js')), guardPins.script(env));
  assert.match(text(built.files.get('b/abc1234/guard.js')), /'\/b\/abc1234\/vendor\/ethers\.umd\.min\.js'/);
  assert.ok(!text(built.files.get('b/abc1234/guard.js')).includes("'/vendor/"));
  assert.ok(!/url\(\/fonts\//.test(text(built.files.get('b/abc1234/site.css'))), 'fonts from the same build');
  for (const [name, f] of built.files) if (f.kind === 'asset') assert.equal(f.cache, 'public, max-age=31536000, immutable', name);
  assert.equal(built.files.get('sw.js').cache, 'no-cache', 'the service worker sits at the root, checked on each load');
  assert.equal(built.files.get('favicon.ico').type, 'image/png');
  // Unnamed, a build is named by what's in it: the same content, the same name.
  const a = site.build({ e: env }), b = site.build({ e: env });
  assert.match(a.id, /^[0-9a-f]{12}$/);
  assert.equal(a.id, b.id);
  assert.notEqual(site.build({ e: { ...env, swapFeeWalletEvm: '0x' + '42'.repeat(20) } }).id, a.id, 'other pins, another build');
  assert.throws(() => site.build({ e: env, id: '../x' }), /build name/);
});

test('the slots: what changes after a deploy is left for the page\'s script, with the defaults in place', () => {
  const built = site.build({ e: env, id: 'abc1234' });
  const home = text(built.files.get('index.html'));
  assert.match(home, /<span class="slot" data-svc="trade"><a href="\/trade">Trade<\/a><\/span>/);
  assert.match(home, /<div data-banner><\/div>/);
  const safety = text(built.files.get('safety'));
  assert.match(safety, /<span class="slot" data-svc="token_report" hidden>/, 'a service hidden by default is built hidden');
  assert.match(safety, /<span data-fill="price:token_quick_check">\$0\.25<\/span>/, 'a price, with its default');
  // In <head> and the structured data a figure is plain text (search engines read the page as built).
  const head = safety.slice(0, safety.indexOf('</head>'));
  assert.ok(!head.includes('data-fill'));
  assert.match(text(built.files.get('research')), /<div data-glance><\/div>/);
  assert.match(text(built.files.get('agents')), /<span data-agent-links><a href="\/agents\/wallet-checkup">Wallet Checkup<\/a> · /);
  // A desk hidden by default is built out of the index: no canonical link, noindex (a pause is the page script's).
  assert.match(text(built.files.get('perps')), /<link rel="canonical"/);
  const services = require('../src/admin/services');
  const perps = services.SERVICES[services.PAGE_OF['/perps']];
  const kept = perps.default_state;
  perps.default_state = 'hidden';
  try {
    const hidden = text(site.build({ e: env, id: 'abc1234' }).files.get('perps'));
    assert.match(hidden, /<meta name="robots" content="noindex">/);
    assert.ok(!/rel="canonical"/.test(hidden));
  } finally { perps.default_state = kept; }
});

test('the committed public settings: the build reads only them, and puts every setting back afterwards', () => {
  const vars = site.committed();
  assert.equal(vars.PUBLIC_URL, 'https://rektbull.com');
  assert.ok(!Object.keys(vars).some(k => k.startsWith('_')), 'notes left out');
  for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(site.SETTINGS_FILE, 'utf8')))) {
    if (k.startsWith('_')) continue;
    assert.ok(!/KEY_VERSION|SECRET|PRIVATE|MNEMONIC|DATABASE|TOKEN|PASSWORD/.test(k), `${k}: never a secret`);
    assert.equal(typeof v, 'string', k);
  }
  const before = { ...process.env };
  const cached = require.cache[require.resolve('../src/config/env')].exports;
  process.env.SWAP_FEE_WALLET_EVM = '0x' + '77'.repeat(20);
  try {
    const pins = site.withSettings({ ...vars, AUTO_TRADING_NETWORKS: '{}' }, e => {
      assert.equal(e.nodeEnv, 'production');
      assert.equal(e.swapFeeWalletEvm, '', 'the running service\'s own settings never reach the build');
      return guardPins.build(e);
    });
    assert.deepEqual(pins.feeWallets, { swap: null });
    assert.ok(!Object.values(pins.evm).some(c => Object.values(c.contracts).some(x => x.kind === 'trade_router')), 'AUTO_TRADING_NETWORKS read from the settings too');
  } finally {
    delete process.env.SWAP_FEE_WALLET_EVM;
  }
  assert.deepEqual({ ...process.env }, before, 'process.env put back');
  assert.equal(require('../src/config/env'), cached, 'the running settings put back');
});

test('the boot check: production starts only with the committed pins and a build name', () => {
  const vars = site.committed();
  const as = (over = {}, buildId = 'abc1234') => ({ ...site.withSettings({ ...vars, ...over }, e => e), buildId });
  assert.equal(site.checkSettings({ ...env, nodeEnv: 'test' }), undefined, 'only in production');
  assert.doesNotThrow(() => site.checkSettings(as()));
  // The image carries the committed file, and production fills from it what the service doesn't set (src/server.js).
  const ps = require('../src/config/publicSettings');
  assert.deepEqual(ps.fill({ SIWE_DOMAIN: 'x.example', OTHER: '1' }), { ...vars, SIWE_DOMAIN: 'x.example', OTHER: '1' }, 'fills what is unset, never changes what is set');
  assert.equal(ps.fill({ PUBLIC_URL: '' }).PUBLIC_URL, vars.PUBLIC_URL, 'empty counts as unset');
  assert.doesNotThrow(() => site.checkSettings({ ...site.withSettings(ps.fill({}), e => e), buildId: 'abc1234' }), 'a service that sets none of them starts');
  assert.throws(() => site.checkSettings(as({}, '')), /BUILD_ID/);
  assert.throws(() => site.checkSettings(as({ SWAP_FEE_WALLET_EVM: '0x' + '11'.repeat(20) })), /deploy\/public-settings\.json[\s\S]*pins\.feeWallets\.swap/);
  assert.throws(() => site.checkSettings(as({ SIWE_DOMAIN: 'other.example' })), /pins\.signIn\.domain/);
  assert.throws(() => site.checkSettings(as({ PUBLIC_URL: 'https://other.example' })), /publicUrl/);
  // The IndexNow key: its proof file is published from the committed settings, so a ping with another would fail.
  assert.throws(() => site.checkSettings(as({ INDEXNOW_KEY: 'a'.repeat(32) })), /indexNowKey/);
  // A setting the pins read straight from the environment (the automatic-trading networks) counts too.
  process.env.AUTO_TRADING_NETWORKS = '{}';
  try { assert.throws(() => site.checkSettings(as()), /pins\.(evm|typed)/); } finally { delete process.env.AUTO_TRADING_NETWORKS; }
  assert.deepEqual(site.differences({ a: { b: 1, c: 2 } }, { a: { b: 1, c: 3 }, d: 1 }), ['a.c', 'd']);
});

test('the server: everything it answers is sandboxed; its own pages run no script and use the build\'s stylesheet', async t => {
  const server = require('../src/app').createApp().listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = await fetch(`${base}/v1/site`);
  assert.match(api.headers.get('content-security-policy'), /^sandbox;/);
  const s = await api.json();
  assert.deepEqual(Object.keys(s).sort(), ['agent_links', 'agents', 'banner', 'fills', 'pages', 'services']);
  assert.equal(s.fills['price:token_quick_check'], '$0.25');
  assert.equal(s.services.token_report, 'hidden');
  const agent = await fetch(`${base}/agents/wallet-checkup`);
  assert.match(agent.headers.get('content-security-policy'), /^sandbox;/);
  const html = await agent.text();
  assert.ok(scriptTags(html).every(([attrs]) => /application\/ld\+json/.test(attrs)), 'no script');
  assert.match(html, /<body class="static">/);
  const home = await (await fetch(`${base}/`)).text();
  const prefix = home.match(/href="(\/b\/[a-z0-9]+)\/site\.css"/)[1];
  assert.match(html, new RegExp(`<link rel="stylesheet" href="${prefix}/site\\.css">`), 'the same build as the pages');
  // The built pages carry their own policy, which lets their own scripts run (and only theirs).
  const page = await fetch(`${base}/trade`);
  assert.equal(page.headers.get('content-security-policy'), site.PAGE_CSP);
  assert.match(site.PAGE_CSP, /frame-ancestors 'none'/);
  const tg = await fetch(`${base}/tg`);
  assert.equal(tg.headers.get('content-security-policy'), site.TG_CSP);
  assert.equal(tg.headers.get('x-frame-options'), null, 'Telegram\'s web clients frame the Mini App');
  assert.equal((await fetch(`${base}/trade`)).headers.get('x-frame-options'), 'SAMEORIGIN');
  const missing = await fetch(`${base}/nope`, { headers: { accept: 'text/html' } });
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('content-security-policy'), site.PAGE_CSP);
});

test('production: the API serves no page, no script and no stylesheet; its own pages name CI\'s build', async t => {
  const kept = { nodeEnv: env.nodeEnv, buildId: env.buildId };
  Object.assign(env, { nodeEnv: 'production', buildId: 'abc1234' });
  let server;
  try { server = require('../src/app').createApp().listen(0); } finally { Object.assign(env, kept); }
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const p of ['/', '/trade', '/tg', '/robots.txt', '/sw.js', '/b/abc1234/guard.js', '/b/abc1234/guard-pins.js', '/b/abc1234/site.css', '/guard.js', '/common.js', '/vendor/ethers.umd.min.js', '/guard-pins.js', '/fonts/bricolage.woff2']) {
    const r = await fetch(base + p, { headers: { accept: 'text/html' } });
    assert.equal(r.status, 404, p);
    assert.match(r.headers.get('content-type'), /application\/json/, `${p}: not even a not-found page`);
    assert.match(r.headers.get('content-security-policy'), /^sandbox;/, p);
  }
  const html = await (await fetch(`${base}/agents/wallet-checkup`)).text();
  assert.match(html, /<link rel="stylesheet" href="\/b\/abc1234\/site\.css">/);
  assert.match(html, /href="\/b\/abc1234\/fonts\/bricolage\.woff2"/);
  assert.equal((await fetch(`${base}/v1/site`)).status, 200);
});

test('scripts/build-site.js: the bucket\'s folders from the committed settings, and the policies for the load balancer', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-site-'));
  try {
    execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'build-site.js'), '--build', 'abc1234', '--out', out], { env: { PATH: process.env.PATH }, stdio: 'pipe' });
    assert.deepEqual(fs.readdirSync(out).sort(), ['assets', 'files', 'headers.json', 'pages', 'worker']);
    assert.ok(fs.existsSync(path.join(out, 'assets', 'b', 'abc1234', 'guard.js')));
    assert.ok(fs.existsSync(path.join(out, 'pages', 'index.html')) && fs.existsSync(path.join(out, 'pages', 'trade')) && fs.existsSync(path.join(out, 'pages', '404.html')));
    assert.ok(fs.existsSync(path.join(out, 'worker', 'sw.js')) && fs.existsSync(path.join(out, 'files', 'robots.txt')));
    const pins = fs.readFileSync(path.join(out, 'assets', 'b', 'abc1234', 'guard-pins.js'), 'utf8');
    assert.equal(pins, site.withSettings(site.committed(), e => guardPins.script(e)), 'the pins from the committed settings');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, 'headers.json'), 'utf8')), site.LB_HEADERS);
    // CI checks the load balancer adds them before it uploads the pages (gcloud's descriptions of each backend).
    const lb = path.join(out, 'lb');
    fs.mkdirSync(lb);
    // And the API's backend: serverless NEGs in the build's region for rektbull-api (gcloud's NEG descriptions in negs/).
    const negUrl = r => `https://www.googleapis.com/compute/v1/projects/p/regions/${r}/networkEndpointGroups/rektbull-api-neg`;
    const neg = (r, over = {}) => ({ selfLink: negUrl(r), region: `https://www.googleapis.com/compute/v1/projects/p/regions/${r}`, networkEndpointType: 'SERVERLESS', cloudRun: { service: 'rektbull-api' }, ...over });
    const describe = (over, { groups = [negUrl('europe-west6')], negs = [neg('europe-west6')] } = {}) => {
      for (const [name, h] of Object.entries(site.LB_HEADERS)) fs.writeFileSync(path.join(lb, `${name}.json`), JSON.stringify({ name, customResponseHeaders: over[name] || h.map(x => x.replace(': ', ':')), ...(name === 'rektbull-api' ? { backends: groups.map(group => ({ group })) } : {}) }));
      fs.rmSync(path.join(lb, 'negs'), { recursive: true, force: true });
      fs.mkdirSync(path.join(lb, 'negs'));
      negs.forEach((n, i) => fs.writeFileSync(path.join(lb, 'negs', `${i + 1}.json`), JSON.stringify(n)));
    };
    const run = args => execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'build-site.js'), '--check-lb', lb, ...args], { stdio: 'pipe' }).toString();
    const check = () => run(['--region', 'europe-west6']);
    describe({});
    assert.match(check(), /adds the headers the site was built for, and sends the API to rektbull-api in europe-west6/);
    assert.throws(() => run([]), /--region <region>/, 'the build\'s region is needed');
    // The load balancer set up in one region, the build deploying to another: refused before anything goes live.
    describe({}, { groups: [negUrl('us-central1')], negs: [neg('us-central1')] });
    assert.throws(check, /backend .*regions\/us-central1\/.* isn't a network endpoint group in europe-west6/);
    describe({}, { groups: [] , negs: [] });
    assert.throws(check, /rektbull-api: no backends/);
    describe({}, { negs: [] });
    assert.throws(check, /rektbull-api-neg not read/);
    describe({}, { negs: [neg('europe-west6', { cloudRun: { service: 'rektbull-worker' } })] });
    assert.throws(check, /in europe-west6 for rektbull-worker, not serverless for rektbull-api in europe-west6/);
    describe({}, { groups: [negUrl('europe-west6'), negUrl('us-central1')], negs: [neg('europe-west6'), neg('us-central1')] });
    assert.throws(check, /us-central1.* isn't a network endpoint group in europe-west6/, 'every backend, not just one');
    describe({});
    describe({ 'rektbull-api': ['X-Content-Type-Options: nosniff'] });
    assert.throws(check, /rektbull-api: no content-security-policy/);
    describe({ 'rektbull-site-pages': site.LB_HEADERS['rektbull-site-pages'].map(h => h.replace("script-src 'self';", "script-src 'self' https:;")) });
    assert.throws(check, /rektbull-site-pages: content-security-policy is/);
    assert.match(execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'build-site.js'), '--lb-commands']).toString(), /gcloud compute backend-services update rektbull-api --global/);
    const scripts = csp => csp.split('; ').find(d => d.startsWith('script-src ')).split(' ').slice(1);
    assert.deepEqual(scripts(site.PAGE_CSP), ["'self'"], 'scripts only from the site');
    assert.deepEqual(scripts(site.TG_CSP), ["'self'", 'https://telegram.org'], 'and Telegram\'s own, on /tg');
    assert.match(site.API_CSP, /^sandbox; default-src 'none';/);
    assert.throws(() => execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'build-site.js'), '--out', out], { stdio: 'pipe' }), /--build/);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
