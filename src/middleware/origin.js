/**
 * The origin lock, for a proxy in front of the site (Cloudflare; docs/ADMIN.md, "Cloudflare in front").
 *
 * Behind Google's load balancer, Cloud Run can take traffic from the load balancer only. Behind Cloudflare it
 * can't: the service's own address (…run.app) stays reachable, and a request sent there could carry any country
 * header it likes and walk past the region blocks (compliance/regions.js). So Cloudflare adds a secret header to
 * every request it forwards (a Transform Rule), and with ORIGIN_SECRET set, a request without it is refused.
 *
 * Only then is the visitor's own address taken from the proxy's header (CLIENT_IP_HEADER, e.g. CF-Connecting-IP):
 * otherwise every visitor would look like one of Cloudflare's addresses, and the per-address limits (free points,
 * free previews, the API's rate limit) would be shared by everyone. Without the lock that header is ignored, since
 * anyone could send it.
 */
const crypto = require('crypto');
const net = require('net');
const env = require('../config/env');

const same = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function originLock(req, res, next) {
  if (!env.originSecret) return next();
  if (!same(req.get(env.originSecretHeader) || '', env.originSecret)) {
    return res.status(403).type('text/plain').send('Open RektBull at its own address.');
  }
  const ip = env.clientIpHeader ? String(req.get(env.clientIpHeader) || '').trim() : '';
  if (ip && net.isIP(ip)) Object.defineProperty(req, 'ip', { value: ip, configurable: true, enumerable: true });
  next();
}

module.exports = { originLock };
