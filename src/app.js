require('express-async-errors');
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const logger = require('./config/logger');
const { optionalAuth } = require('./middleware/auth');
const routes = require('./routes');

function createApp() {
  const app = express();
  app.set('trust proxy', 1); // behind Cloud Run's load balancer
  // Behind Cloudflare: only requests carrying its secret header, and the visitor's address from it (middleware/origin.js).
  app.use(require('./middleware/origin').originLock);
  // Nothing the API answers runs: every response is sandboxed (the load balancer adds the same in production;
  // docs/DEPLOY.md, "Hosting"). The built pages, served from here only outside production, carry their own policy
  // (src/pages/site.js), which lets their own scripts run.
  const site = require('./pages/site');
  // Helmet sets exactly that policy (src/pages/site.js API_CSP, the same one the load balancer sends), none of its own.
  const apiCsp = Object.fromEntries(site.API_CSP.split(';').map(d => d.trim()).filter(Boolean).map(d => { const [name, ...values] = d.split(/\s+/); return [name, values]; }));
  app.use(helmet({ contentSecurityPolicy: { useDefaults: false, directives: apiCsp } }));
  app.use(require('compression')()); // gzip: about half the bytes on a first visit
  app.use(express.json({ limit: '100kb' }));
  // The API is rate-limited per IP; pages and their files aren't (one page load makes many requests). A request that
  // protects money already in a position (a sale, a close, a stop-loss, a cancel, a stop, a venue's answer reported:
  // lib/protective.js) counts in a bucket of its own, so reads from the same address (a busy page, a household behind
  // one IP) never use up what it needs; and the provider calls it makes are protective, so a provider's daily
  // allowance never refuses them (providers/usage.js) (#217 review).
  const { isProtective } = require('./lib/protective');
  const perMinute = require('./config/env').apiRateLimitPerMinute;
  app.use(rateLimit({
    windowMs: 60 * 1000, limit: perMinute, standardHeaders: 'draft-7', legacyHeaders: false,
    // Every page load reads /v1/site and a data page /v1/glance (in memory, or memoized for minutes), so they're left out
    // of the limit, like the pages themselves were when the server rendered those bits into them.
    skip: req => (!req.path.startsWith('/v1/') && req.path !== '/mcp') || req.path === '/v1/site' || req.path === '/v1/glance' || isProtective(req),
  }));
  app.use(rateLimit({
    windowMs: 60 * 1000, limit: perMinute, standardHeaders: 'draft-7', legacyHeaders: false,
    // Its own limiter, so its own count per address: what reads use never counts here.
    skip: req => !isProtective(req),
  }));
  app.use((req, res, next) => (isProtective(req) ? require('./providers/usage').protective(next) : next()));
  // What the owners set in the admin panel (prices, agents, switches): read again at most once a minute, and put into
  // the server-rendered pages and text files as they're sent (today's prices: {{price:...}}, payments/catalog fill()).
  // The built pages get the same from /v1/site in the browser (src/pages/siteState.js).
  const adminSettings = require('./admin/settings');
  const { fill } = require('./payments/catalog');
  const { stripPage } = require('./admin/agentStates');
  app.use((req, res, next) => {
    const send = res.send;
    res.send = function (body) {
      const type = String(res.get('content-type') || '');
      if (typeof body === 'string' && /html/.test(type)) body = stripPage(require('./admin/services').stripPage(body, req.path)).replace('<!--#banner-->', require('./admin/banner').html());
      if (typeof body === 'string' && body.includes('{{') && /html|text\/plain/.test(type)) body = fill(body);
      return send.call(this, body);
    };
    adminSettings.fresh().then(() => next(), next);
  });
  // The MetaMask Snap calls these from inside MetaMask (another origin), with its link token in a header.
  // Only the routes a link token may use; no cookies are involved, so any origin is fine.
  const { ALLOWED } = require('./auth/extensionTokens');
  app.use((req, res, next) => {
    if (!ALLOWED.some(([, p]) => p === req.path)) return next();
    res.set({ 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-max-age': '600', 'cross-origin-resource-policy': 'cross-origin' });
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });
  // The MCP server (and the API's reference) are for any client, browsers on other sites included:
  // a bearer token, never a cookie, so no origin can act as a signed-in user.
  app.use(['/mcp', '/v1/openapi.json', '/v1/developers'], (req, res, next) => {
    res.set({ 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-max-age': '600', 'cross-origin-resource-policy': 'cross-origin' });
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });
  app.use(optionalAuth);
  app.use(require('./mcp/server').router);
  app.use(routes);

  // The pages and their files (the wallet signs everything; no page holds a key): built once (src/pages/site.js). In
  // production CI builds them into the bucket and the API serves none of them, nor any script; anywhere else the same
  // build is made here, from this server's own settings, and served from memory.
  const env = require('./config/env');
  const seo = require('./pages/seo');
  const base = env.publicUrl;
  // Outside production the settings can change while the server runs (tests do), so the build is made again when what
  // the boot check compares changes (the pins, the site's address): a new build has a new name, so no browser keeps
  // the old pins. In production nothing here is built.
  let built = null;
  let made = null;
  const current = () => {
    const key = JSON.stringify({ pins: require('./pages/guardPins').build(env), publicUrl: env.publicUrl });
    if (key !== made) { built = site.build({ e: env }); made = key; }
    return built;
  };
  if (env.nodeEnv !== 'production') current();
  // The server-rendered pages below use the build's stylesheet and fonts: this build's, or in production CI's (BUILD_ID).
  const ci = `/b/${env.buildId}`;
  const prefix = () => (built ? current().prefix : ci);
  if (built) {
    app.use((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      const built = current();
      const f = built.files.get(req.path === '/' ? 'index.html' : decodeURIComponent(req.path.slice(1)));
      if (!f || req.path === '/404.html' || req.path === '/index.html') return next();
      if (f.kind === 'page') {
        res.set('Content-Security-Policy', req.path === '/tg' ? site.TG_CSP : site.PAGE_CSP);
        // The Telegram Mini App is shown inside Telegram's web clients, which frame it (its policy names them).
        if (req.path === '/tg') res.removeHeader('X-Frame-Options');
      }
      res.set({ 'Content-Type': f.type, 'Cache-Control': f.cache });
      // A build's files are fetched by the server-rendered pages too, whose sandbox gives them no origin (fonts need
      // CORS for that, and helmet's same-origin resource policy would refuse the stylesheet): they're public anyway.
      if (f.kind === 'asset') res.set({ 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' });
      res.end(req.method === 'HEAD' ? undefined : f.body);
    });
  }

  // The server-rendered pages: plain HTML in the shared shell, with no script (they're sandboxed like everything the
  // API answers), and the build's stylesheet.
  const fs = require('fs');
  const SHELL = fs.readFileSync(path.join(__dirname, 'pages', 'server.html'), 'utf8');
  const serverPage = (shell, p, current) => site.assetPaths(seo.withFaqData(site.shell(shell.replace('<!--#meta-->', seo.headFor(p.head)).replace('<!--#body-->', p.body), current)), prefix());

  // Each published weekly digest at its own address, rendered on the server (src/pages/digestPage.js).
  const published = async () => (env.databaseUrl ? require('./services/research').digests().catch(() => []) : []);
  app.get('/research/:week', async (req, res, next) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(req.params.week) || !env.databaseUrl) return next();
    try {
      const research = require('./services/research');
      const d = await research.digest(req.params.week).catch(err => { if (err instanceof research.ResearchRefused) return null; throw err; });
      if (!d) return next();
      const p = require('./pages/digestPage').page(d, await published(), base);
      res.type('html').set('cache-control', 'public, max-age=300').send(serverPage(SHELL, p, '/research'));
    } catch (err) { next(err); }
  });

  // Protocol records: /dapps and /dapps/<slug>, rendered on the server (src/pages/dappPage.js).
  const dappPage = require('./pages/dappPage');
  const records = async () => dappPage.eligible(await require('./providers/llama').protocols());
  const recordShell = SHELL.replace(/<!--#footer:[\s\S]*?-->/, '<!--#footer:Facts from DefiLlama and Merkl, each with its source. A record is never proof that a protocol is safe. Not advice.-->');
  app.get('/dapps', async (req, res, next) => {
    try {
      res.type('html').set('cache-control', 'public, max-age=600').send(serverPage(recordShell, dappPage.index(await records(), base), '/discover'));
    } catch (err) { next(err); }
  });
  app.get('/dapps/:slug', async (req, res, next) => {
    if (!/^[a-z0-9-]{1,80}$/.test(req.params.slug)) return next();
    try {
      const d = await dappPage.gather(req.params.slug);
      if (!d) return next();
      res.type('html').set('cache-control', 'public, max-age=600').send(serverPage(recordShell, dappPage.page(d, base), '/discover'));
    } catch (err) { next(err); }
  });

  // One page per AI agent: /agents/<slug>, rendered on the server (src/pages/agentPage.js).
  const agentPage = require('./pages/agentPage');
  const agentShell = SHELL.replace(/<!--#footer:[\s\S]*?-->/, '<!--#footer:Agents send what RektBull\'s checks found, each with its source; a clean result is never proof that something is safe. Not advice.-->');
  app.get('/agents/:slug', (req, res, next) => {
    const p = agentPage.page(req.params.slug, base);
    if (!p) return next();
    res.type('html').set('cache-control', 'public, max-age=600').send(serverPage(agentShell, p, '/agents'));
  });

  // What changes with what's published: the sitemap and llms.txt (robots.txt is built with the pages).
  const text = (type, maxAge) => (_req, res, body) => res.type(type).set('cache-control', `public, max-age=${maxAge}`).send(body);
  app.get('/sitemap.xml', async (req, res) => {
    const [weeks, dapps] = await Promise.all([published(), records().catch(() => [])]);
    text('application/xml', 3600)(req, res, seo.sitemap(base, [
      ...weeks.map(w => ({ loc: `${base}/research/${w.week_start}`, lastmod: w.published_at ? new Date(w.published_at).toISOString().slice(0, 10) : null })),
      ...agentPage.list().map(a => ({ loc: `${base}/agents/${a.slug}` })),
      ...(dapps.length ? [{ loc: `${base}/dapps` }] : []),
      ...dapps.map(p => ({ loc: `${base}/dapps/${p.slug}` })),
    ]));
  });
  app.get('/llms.txt', async (req, res) => text('text/plain; charset=utf-8', 3600)(req, res, seo.llms(base, await published())));

  // A page that doesn't exist: the built not-found page (the bucket's own, in production), JSON for the API.
  app.use((req, res) => {
    if (built && req.method === 'GET' && !req.path.startsWith('/v1/') && req.accepts(['json', 'html']) === 'html') {
      return res.status(404).set('Content-Security-Policy', site.PAGE_CSP).type('html').send(current().files.get('404.html').body);
    }
    res.status(404).json({ error: 'not_found' });
  });
  app.use(errorHandler);
  return app;
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, _next) {
  const status = err.status || 500;
  if (status >= 500) logger.error('request failed', { path: req.path, error: err.message, stack: err.stack });
  res.status(status).json({ error: err.isNoDatabase ? 'unavailable' : status >= 500 ? 'server_error' : 'request_failed', message: status >= 500 && status !== 503 ? 'Something went wrong on our side.' : err.message,
    ...(status < 500 && err.code ? { code: err.code } : {}), ...(status < 500 && Array.isArray(err.ends) ? { ends: err.ends } : {}), ...(status < 500 && err.confirm ? { confirm: err.confirm } : {}) });
}

module.exports = { createApp, errorHandler };
