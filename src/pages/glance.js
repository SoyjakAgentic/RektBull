/**
 * "At a glance": a few facts for a data page, each with its source and the
 * time it was read: GET /v1/glance?page=/research, shown by the page's script
 * (public/common.js) as text. The page's tables give the detail; this block
 * gives anyone skimming the page's key numbers in plain words.
 *
 * The facts come from the same cached services the page's own API calls use.
 * Each block is kept 5 minutes; a source that is slow (over 1.5 seconds) or
 * fails leaves the last good block, or none: the page is never held up.
 */
const logger = require('../config/logger');

const TTL = 5 * 60 * 1000;
const RETRY = 30 * 1000;
const WAIT = 1500;
const memo = new Map();

const usd = v => {
  if (v === null || v === undefined || Number.isNaN(v)) return 'not recorded';
  const a = Math.abs(v);
  const [d, s] = a >= 1e9 ? [1e9, 'B'] : a >= 1e6 ? [1e6, 'M'] : a >= 1e3 ? [1e3, 'K'] : [1, ''];
  return `$${(v / d).toLocaleString('en-US', { maximumFractionDigits: d === 1 ? 0 : 1 })}${s}`;
};
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const day = iso => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** Each page's facts: [{ text, source, href? }]. */
const FACTS = {
  async '/research'() {
    const research = require('../services/research');
    const [r, latest] = await Promise.all([
      research.hacks({ days: 90 }),
      require('../config/env').databaseUrl ? research.digest(null).catch(() => null) : null,
    ]);
    const label = { 30: 'In the last 30 days', 90: 'In the last 90 days', 365: 'In the last year' };
    const out = r.stats.map(s => ({ text: `${label[s.days] || `In the last ${s.days} days`}: ${usd(s.lost_usd)} lost in ${plural(s.count, 'recorded hack')}${s.unrecorded ? ` (${s.unrecorded} with no amount recorded)` : ''}${s.returned_usd ? `; ${usd(s.returned_usd)} returned` : ''}.`, source: r.source }));
    const top = r.techniques[0];
    if (top) out.push({ text: `The costliest way in over 90 days: ${top.technique}, ${usd(top.lost_usd)} across ${plural(top.count, 'hack')}.`, source: r.source });
    if (latest) out.push({ text: `The latest weekly digest covers the week of ${day(latest.week_start)}.`, source: 'RektBull Research', href: `/research/${latest.week_start}` });
    return out;
  },
};

/** "19 October 2026, 14:05": when the facts were read (UTC). */
const asOf = at => `${at.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}, ${at.toISOString().slice(11, 16)}`;

const within = (p, ms) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms).unref())]);

const inFlight = new Map();

/** A page's facts: { items: [{ text, source, href? }], at, as_of }, or null (it has none, or none could be read). */
async function facts(route, now = Date.now()) {
  const fn = FACTS[route];
  if (!fn) return null;
  const hit = memo.get(route);
  if (hit && now < hit.until) return hit.value;
  // One read per page at a time: concurrent requests for a block that's cold or expired share it (the route is public
  // and outside the rate limit, so they mustn't each start the page's reads; a slow one is then held off by RETRY).
  if (!inFlight.has(route)) inFlight.set(route, refresh(route, fn, hit, now).finally(() => inFlight.delete(route)));
  return inFlight.get(route);
}

async function refresh(route, fn, hit, now) {
  try {
    const items = (await within(fn(), WAIT)).filter(i => i && i.text)
      .map(i => ({ text: String(i.text), source: String(i.source || ''), ...(typeof i.href === 'string' && /^\/[a-z0-9/_#?=&.-]*$/i.test(i.href) ? { href: i.href } : {}) }));
    const at = new Date(now);
    const value = items.length ? { items, at: at.toISOString(), as_of: asOf(at) } : null;
    memo.set(route, { value, until: now + TTL });
    return value;
  } catch (err) {
    logger.warn('at a glance: facts not read', { route, error: err.message });
    memo.set(route, { value: hit?.value || null, until: now + RETRY });
    return hit?.value || null;
  }
}

module.exports = { facts, FACTS, clear: () => { memo.clear(); inFlight.clear(); } };
