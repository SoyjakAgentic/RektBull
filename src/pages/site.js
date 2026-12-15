/**
 * The site's pages and files, built once (docs/SIGNING_GUARD.md, "Hosting").
 *
 * In production CI builds them (scripts/build-site.js) from the repository and the committed public settings
 * (deploy/public-settings.json) into a bucket only CI can write, and the API serves no page and no script: the load
 * balancer sends the pages and their files to the bucket and `/v1` (and the few server-rendered pages) to Cloud Run,
 * under `Content-Security-Policy: sandbox`. Anywhere else the app builds the same site in memory and serves it.
 *
 * Every script and stylesheet is served under one build's name, /b/<build>/…, and the pages name only that build's,
 * so a browser can't hold the guard from one build with the pins or a page script from another. The pins themselves
 * (/b/<build>/guard-pins.js) are built from the same settings, and the server refuses to start in production if its
 * own settings would pin anything else (boot.js).
 *
 * What changes per request (the admin banner, paused or hidden services and agents, today's prices, the "At a glance"
 * facts) isn't in the built page: the page shows the defaults, and common.js applies /v1/site and /v1/glance, as text.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PUB = path.join(__dirname, '..', '..', 'public');
const PARTS = __dirname;

const PAGES = { '/': 'home.html', '/discover': 'discover.html', '/markets': 'markets.html', '/opportunities': 'opportunities.html', '/portfolio': 'portfolio.html', '/research': 'research.html', '/safety': 'safety.html', '/find': 'find.html', '/trade': 'trade.html', '/perps': 'perps.html', '/aster': 'aster.html', '/gmx': 'gmx.html', '/predictions': 'predictions.html', '/points': 'points.html', '/launches': 'launches.html', '/governance': 'governance.html', '/extension': 'extension.html', '/developers': 'developers.html', '/agents': 'agents.html', '/about': 'about.html', '/privacy': 'privacy.html', '/terms': 'terms.html' };
// Find money and Governance sit under Opportunities in the menu; Perps and the other desks under Trade.
const MENU = { '/find': '/opportunities', '/governance': '/opportunities', '/perps': '/trade', '/aster': '/trade', '/gmx': '/trade', '/predictions': '/trade' };
// Pages outside the menu and the sitemap (noindex): one token's page, the admin panel, the Telegram Mini App, not found.
const OTHER = { '/token': ['token.html', '/launches'], '/admin': ['admin.html', '/admin'], '/tg': ['tg.html', null], '/404': ['404.html', '/404'] };

// Fonts come from here, not a font CDN, so no visitor's address goes to a third party.
const FONTS = {
  'bricolage.woff2': ['@fontsource-variable/bricolage-grotesque', 'bricolage-grotesque-latin-wght-normal.woff2'],
  'plex-sans-400.woff2': ['@fontsource/ibm-plex-sans', 'ibm-plex-sans-latin-400-normal.woff2'],
  'plex-sans-500.woff2': ['@fontsource/ibm-plex-sans', 'ibm-plex-sans-latin-500-normal.woff2'],
  'plex-sans-600.woff2': ['@fontsource/ibm-plex-sans', 'ibm-plex-sans-latin-600-normal.woff2'],
  'plex-mono-400.woff2': ['@fontsource/ibm-plex-mono', 'ibm-plex-mono-latin-400-normal.woff2'],
  'plex-mono-500.woff2': ['@fontsource/ibm-plex-mono', 'ibm-plex-mono-latin-500-normal.woff2'],
};
const fontFile = name => path.join(path.dirname(require.resolve(`${FONTS[name][0]}/package.json`)), 'files', FONTS[name][1]);
const ethersFile = () => path.join(path.dirname(require.resolve('ethers')), '..', 'dist', 'ethers.umd.min.js');

// The pages' policy: scripts only from the site itself (never inline), its API, and Polymarket's order book and
// geoblock check (the Predictions page sends the user's signed orders straight there). Also put in each page as a
// <meta> tag, so the page carries it whoever serves it; frame-ancestors only works as a header.
const CSP = [
  "default-src 'self'", "base-uri 'self'", "object-src 'none'", "script-src 'self'", "script-src-attr 'none'",
  "style-src 'self' 'unsafe-inline'", "img-src 'self' data:", "font-src 'self'",
  "connect-src 'self' https://clob.polymarket.com https://polymarket.com", "form-action 'self'", 'upgrade-insecure-requests',
];
const PAGE_CSP = [...CSP, "frame-ancestors 'none'"].join('; ');
// The Telegram Mini App: Telegram's script, and shown inside Telegram's web clients (which frame it).
const TG_CSP = [...CSP.map(d => (d === "script-src 'self'" ? "script-src 'self' https://telegram.org" : d)),
  "frame-ancestors 'self' https://web.telegram.org https://webk.telegram.org https://webz.telegram.org"].join('; ');
const metaCsp = policy => `<meta http-equiv="Content-Security-Policy" content="${policy.split('; ').filter(d => !d.startsWith('frame-ancestors')).join('; ')}">`;
// What the API's responses get (docs/DEPLOY.md: the load balancer adds it too): nothing in them runs. The
// server-rendered pages are plain HTML with the build's stylesheet and fonts, which load from the bucket.
const API_CSP = "sandbox; default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// What the load balancer adds to each backend's responses (docs/DEPLOY.md, "Hosting"): it replaces any header of the
// same name the backend sent. The bucket's backends: a build's files (/b/*), the pages and other files, the Telegram
// Mini App (/tg); and the API (rektbull-api, a serverless NEG). CI checks they're set before it uploads the pages.
const COMMON = ['X-Content-Type-Options: nosniff', 'Strict-Transport-Security: max-age=31536000; includeSubDomains', 'Referrer-Policy: no-referrer'];
const LB_HEADERS = {
  'rektbull-site-assets': [...COMMON, 'Access-Control-Allow-Origin: *'],
  'rektbull-site-pages': [`Content-Security-Policy: ${PAGE_CSP}`, ...COMMON, 'X-Frame-Options: DENY', 'Cross-Origin-Opener-Policy: same-origin'],
  'rektbull-site-tg': [`Content-Security-Policy: ${TG_CSP}`, ...COMMON],
  'rektbull-api': [`Content-Security-Policy: ${API_CSP}`, ...COMMON],
};

const TYPES = { '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8' };
const typeOf = name => TYPES[path.extname(name)] || 'application/octet-stream';
// How long each kind is kept: a build's own files never change; pages and the service worker are checked on each load.
const CACHE = { asset: 'public, max-age=31536000, immutable', page: 'no-cache', file: 'public, max-age=600', sw: 'no-cache' };

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const partial = name => fs.readFileSync(path.join(PARTS, name), 'utf8');
const NOTE = 'An automated check of known patterns, not financial advice or proof of safety.';

/** The shared header (the menu marking `current`) and footer (its note) put into a page. */
function shell(html, current) {
  const HEADER = partial('header.html');
  return html
    .replace('<!--#header-->', current === '/' ? HEADER.replace('<a class="logo" href="/"', '<a class="logo" href="/" aria-current="page"') : HEADER.replace(`<a href="${current}">`, `<a href="${current}" aria-current="page">`))
    .replace(/<!--#footer(?::([\s\S]*?))?-->/, (_, note) => partial('footer.html').replace('{{NOTE}}', (note || NOTE).trim()));
}

/** Script and stylesheet addresses (and the fonts') moved under the build's name. */
function assetPaths(text, prefix) {
  return text
    .replace(/(<script\b[^>]*\bsrc=")\/(?!\/|b\/)([^"]+\.js)"/g, `$1${prefix}/$2"`)
    .replace(/(<link\b[^>]*\bhref=")\/(?!\/|b\/)([^"]+\.css)"/g, `$1${prefix}/$2"`)
    .replace(/(["(])\/fonts\/([a-z0-9-]+\.woff2)/g, `$1${prefix}/fonts/$2`);
}

/**
 * What changes per request, made into slots the page's script fills (public/common.js, applySite):
 *   <!--svc:ID-->…<!--/svc:ID--> and <!--svc-inline:ID-->…   a service's parts: [data-svc], hidden when it's hidden
 *   <!--agent:ID-->…<!--/agent:ID-->                         an agent's parts: [data-agent], hidden when it's not listed
 *   <!--#agent-links-->                                     the listed agents' pages
 *   <!--#banner-->, <!--#facts-->                           the admin's banner; the "At a glance" facts (/v1/glance)
 *   {{price:ID}} and the rest (payments/catalog fill())     today's figure, [data-fill], the default until then
 * In <head> and the structured data a figure is the default (search engines read the page as built).
 */
function slots(html, { defaults }) {
  const services = require('../admin/services');
  const svcHidden = id => (services.SERVICES[id]?.default_state || 'on') === 'hidden';
  let out = html
    .replace(/<!--svc:([a-z_]+)-->([\s\S]*?)<!--\/svc:\1-->/g, (_, id, inner) => `<div class="slot" data-svc="${id}"${svcHidden(id) ? ' hidden' : ''}>${inner}</div>`)
    .replace(/<!--svc-inline:([a-z_]+)-->([\s\S]*?)<!--\/svc-inline:\1-->/g, (_, id, inner) => `<span class="slot" data-svc="${id}"${svcHidden(id) ? ' hidden' : ''}>${inner}</span>`)
    .replace(/<!--agent:([a-z_]+)-->([\s\S]*?)<!--\/agent:\1-->/g, (_, id, inner) => `<div class="slot" data-agent="${id}">${inner}</div>`)
    .replace('<!--#agent-links-->', () => `<span data-agent-links>${defaults.agentLinks.map(a => `<a href="/agents/${esc(a.slug)}">${esc(a.name)}</a>`).join(' · ')}</span>`)
    .replace('<!--#banner-->', '<div data-banner></div>')
    .replace('<!--#facts-->', '<div data-glance></div>');
  const FILL = /\{\{(?:(?:price|usd|points|fee|profee_note|profee):[a-z0-9_]+|free_points|ai_allowance)\}\}/g;
  const plain = s => s.replace(FILL, m => defaults.fill(m));
  const at = out.indexOf('</head>');
  out = plain(out.slice(0, at)) + out.slice(at)
    .replace(/(<script type="application\/ld\+json">)([\s\S]*?)(<\/script>)/g, (_, a, json, b) => a + plain(json) + b)
    .replace(FILL, m => `<span data-fill="${m.slice(2, -2)}">${esc(defaults.fill(m))}</span>`);
  return out;
}

/** One page, as served: its head, its questions, the header and footer, the operator's details, and its slots. */
function page(file, current, route, { base, e, defaults, prefix }) {
  const seo = require('./seo');
  let html = fs.readFileSync(path.join(PUB, file), 'utf8');
  // A desk hidden by default (its service's default_state) is out of search as built, with no script needed; one the
  // admin hides later gets the same from /v1/site in the browser (src/pages/siteState.js).
  const services = require('../admin/services');
  const hiddenDesk = services.PAGE_OF[route] && services.SERVICES[services.PAGE_OF[route]].default_state === 'hidden';
  const head = () => (hiddenDesk ? seo.head(route, base).replace(/<link rel="canonical"[^>]*>/, '<meta name="robots" content="noindex">') : seo.head(route, base));
  if (current) html = shell(html.replace('<!--#meta-->', head()).replace('</main>', `${seo.faqSection(route)}</main>`), current);
  html = seo.withFaqData(html).replaceAll('{{OPERATOR}}', esc(e.operatorName)).replaceAll('{{CONTACT}}', esc(e.privacyContact));
  html = slots(html, { defaults });
  html = html.replace(/(<meta charset="utf-8">)/, `$1\n  ${metaCsp(route === '/tg' ? TG_CSP : PAGE_CSP)}`);
  return assetPaths(html, prefix);
}

/**
 * The whole site: { id, files } where files maps each object's name in the bucket ('' prefix, no leading slash) to
 * { body, type, cache, kind }. `e` is the settings (config/env shape) the pins and pages are built from.
 */
function build({ e, id = null } = {}) {
  if (id !== null && !/^[a-z0-9]{6,40}$/.test(id)) throw new Error(`build name ${id} isn't 6 to 40 letters and digits`);
  const base = e.publicUrl;
  const defaults = {
    fill: m => require('../payments/catalog').fill(m),
    agentLinks: require('./agentPage').list().map(a => ({ slug: a.slug, name: a.name })),
  };
  // Built under a stand-in name, then named: CI's commit, or (anywhere else) a hash of everything built.
  const TOKEN = '/b/0build0';
  const files = new Map();
  const add = (name, body, cache, kind, type = typeOf(name)) => files.set(name, { body: Buffer.isBuffer(body) ? body : Buffer.from(body), type, cache, kind });
  // The build's own files: every script and stylesheet, the pins, the fonts, and ethers (for the pages that sign with it).
  for (const f of fs.readdirSync(PUB)) {
    if (!/\.(js|css)$/.test(f) || f === 'sw.js') continue;
    let body = fs.readFileSync(path.join(PUB, f), 'utf8');
    if (f === 'site.css') body = assetPaths(body, TOKEN);
    // The guard loads ethers itself on the pages that don't, from the same build.
    if (f === 'guard.js') body = body.replace("'/vendor/ethers.umd.min.js'", `'${TOKEN}/vendor/ethers.umd.min.js'`);
    add(`${TOKEN.slice(1)}/${f}`, body, CACHE.asset, 'asset');
  }
  add(`${TOKEN.slice(1)}/guard-pins.js`, require('./guardPins').script(e), CACHE.asset, 'asset');
  add(`${TOKEN.slice(1)}/vendor/ethers.umd.min.js`, fs.readFileSync(ethersFile()), CACHE.asset, 'asset');
  for (const f of Object.keys(FONTS)) add(`${TOKEN.slice(1)}/fonts/${f}`, fs.readFileSync(fontFile(f)), CACHE.asset, 'asset');
  // Files with lasting addresses: icons, the manifest, the brand's images, and the service worker (it must sit at the root).
  const walk = dir => fs.readdirSync(path.join(PUB, dir), { withFileTypes: true }).flatMap(d => (d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)]));
  for (const f of walk('')) {
    if (/\.(js|css|html)$/.test(f) && f !== 'sw.js') continue;
    add(f.split(path.sep).join('/'), fs.readFileSync(path.join(PUB, f)), f === 'sw.js' ? CACHE.sw : CACHE.file, 'file');
  }
  add('favicon.ico', fs.readFileSync(path.join(PUB, 'favicon-48.png')), CACHE.file, 'file', TYPES['.png']);
  add('robots.txt', require('./seo').robots(base), CACHE.file, 'file');
  // IndexNow's proof that the site is ours (src/services/indexnow.js): the key, at /<key>.txt.
  const key = require('../services/indexnow').keyOf(e);
  if (key) add(`${key}.txt`, key, CACHE.file, 'file');
  // The pages, under their addresses ('/' is index.html; the bucket's not-found page is 404.html).
  const opts = { base, e, defaults, prefix: TOKEN };
  const put = (route, html) => add(route === '/' ? 'index.html' : route === '/404' ? '404.html' : route.slice(1), html, CACHE.page, 'page', TYPES['.html']);
  for (const [route, file] of Object.entries(PAGES)) put(route, page(file, MENU[route] || route, route, opts));
  for (const [route, [file, current]] of Object.entries(OTHER)) put(route, page(file, current, route, opts));

  if (!id) {
    const h = crypto.createHash('sha256');
    for (const [name, f] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) h.update(name).update('\0').update(f.body).update('\0');
    id = h.digest('hex').slice(0, 12);
  }
  const prefix = `/b/${id}`;
  const out = new Map();
  for (const [name, f] of files) {
    const text = /^(text|application\/javascript)/.test(f.type);
    out.set(name.startsWith(TOKEN.slice(1)) ? prefix.slice(1) + name.slice(TOKEN.length - 1) : name,
      text ? { ...f, body: Buffer.from(f.body.toString('utf8').replaceAll(TOKEN, prefix)) } : f);
  }
  return { id, prefix, files: out };
}

/**
 * Settings as the API would read them from these variables (deploy/public-settings.json), and `fn` run with them in
 * place: config/env is read afresh from them, and process.env is theirs while `fn` runs (a few modules read it
 * directly). Everything is put back afterwards.
 */
function withSettings(vars, fn) {
  const file = require.resolve('../config/env');
  const kept = require.cache[file];
  const saved = process.env;
  try {
    process.env = { NODE_ENV: 'production', ...vars };
    delete require.cache[file];
    return fn(require(file));
  } finally {
    process.env = saved;
    if (kept) require.cache[file] = kept;
    else delete require.cache[file];
  }
}

/** The committed public settings (deploy/public-settings.json): name → value, its notes left out. */
const SETTINGS_FILE = path.join(__dirname, '..', '..', 'deploy', 'public-settings.json');
function committed(file = SETTINGS_FILE) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Object.fromEntries(Object.entries(raw).filter(([k, v]) => /^[A-Z][A-Z0-9_]*$/.test(k) && v !== '').map(([k, v]) => [k, String(v)]));
}

/** Where two values differ, as paths ('evm.8453.contracts', 'signIn.domain'): for the boot check's message. */
function differences(a, b, at = '') {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) || Array.isArray(b)) return [at || '(all)'];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap(k => differences(a[k], b[k], at ? `${at}.${k}` : k));
}

/**
 * The boot check (every role, production only): the pages and their pins are built by CI from the committed settings,
 * so a service whose own settings would pin anything else, or name another site, refuses to start: what it prepares
 * would be refused by the guard, or it was set up by someone other than the repository. Also needs BUILD_ID (the
 * server-rendered pages use that build's stylesheet). Throws, naming what differs; returns nothing outside production.
 */
function checkSettings(e, vars = committed()) {
  if (e.nodeEnv !== 'production') return;
  if (!/^[a-z0-9]{6,40}$/.test(e.buildId || '')) throw new Error('BUILD_ID is not set to the site build (CI sets it to the commit; docs/DEPLOY.md, "Hosting")');
  const pins = require('./guardPins');
  // The IndexNow key too: CI publishes its proof file from the committed settings, so a ping with another would fail.
  const keyOf = require('../services/indexnow').keyOf;
  const ours = { pins: pins.build(e), publicUrl: e.publicUrl, indexNowKey: keyOf(e) };
  const theirs = withSettings(vars, c => ({ pins: pins.build(c), publicUrl: c.publicUrl, indexNowKey: keyOf(c) }));
  const diff = differences(ours, theirs);
  if (diff.length) {
    throw new Error(`this service's settings don't match the committed public settings (deploy/public-settings.json), which the site and its signing guard were built from: ${diff.slice(0, 12).join(', ')}${diff.length > 12 ? ` and ${diff.length - 12} more` : ''}. Set the same values, or change the file and deploy again (docs/DEPLOY.md, "Hosting").`);
  }
}

module.exports = { build, shell, assetPaths, withSettings, committed, checkSettings, differences, PAGES, MENU, OTHER, PAGE_CSP, TG_CSP, API_CSP, LB_HEADERS, CACHE, SETTINGS_FILE };
