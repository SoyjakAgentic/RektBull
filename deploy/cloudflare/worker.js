/**
 * RektBull's front door on Cloudflare (docs/ADMIN.md, "Cloudflare in front").
 *
 * A Cloudflare Worker on rektbull.com/* that forwards every request to Google's load balancer (ORIGIN_URL,
 * https://origin.rektbull.com; docs/DEPLOY.md, "Hosting"), which sends the pages to the site's bucket and /v1 to the
 * Cloud Run service. Cloudflare's free plan can't point a proxied domain at another host name by itself (changing the
 * Host header is an Enterprise feature); a Worker can.
 *
 * It adds four headers, and drops any copy a visitor sent, so RektBull can trust them:
 *   X-Origin-Secret   ORIGIN_SECRET (a Worker secret): without it, RektBull refuses the request (middleware/origin.js),
 *                     so nobody can reach the load balancer directly with a forged country
 *   X-Client-IP       the visitor's address (CLIENT_IP_HEADER): per-address limits count the visitor, not Cloudflare
 *   X-Client-Country  Cloudflare's country for the visitor (GEO_COUNTRY_HEADER): the Perps and Predictions region blocks
 *   X-Client-Region   its region code, e.g. ON (GEO_SUBDIVISION_HEADER): blocks such as Ontario
 *
 * Settings on the Worker: ORIGIN_URL (a variable) and ORIGIN_SECRET (a secret: `wrangler secret put ORIGIN_SECRET`).
 * Set the same secret as ORIGIN_SECRET on rektbull-api (Secret Manager).
 */
const OURS = ['x-origin-secret', 'x-client-ip', 'x-client-country', 'x-client-region'];

export default {
  async fetch(request, env) {
    if (!env.ORIGIN_URL || !env.ORIGIN_SECRET) return new Response('RektBull is being set up.', { status: 503 });
    const target = new URL(request.url);
    const origin = new URL(env.ORIGIN_URL);
    target.protocol = origin.protocol;
    target.hostname = origin.hostname;
    target.port = '';

    const headers = new Headers(request.headers);
    for (const h of OURS) headers.delete(h);
    headers.delete('host'); // the load balancer's host, from the URL
    headers.set('x-origin-secret', env.ORIGIN_SECRET);
    const ip = request.headers.get('cf-connecting-ip');
    if (ip) headers.set('x-client-ip', ip);
    if (request.cf?.country) headers.set('x-client-country', request.cf.country);
    if (request.cf?.regionCode) headers.set('x-client-region', request.cf.regionCode);
    headers.set('x-forwarded-host', new URL(request.url).host);

    return fetch(target.toString(), {
      method: request.method,
      headers,
      body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body,
      redirect: 'manual', // RektBull's own redirects go back to the browser as they are
    });
  },
};
