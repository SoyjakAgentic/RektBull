/**
 * What the built pages don't hold, because it changes after a deploy (docs/SIGNING_GUARD.md, "Hosting"): the admin's
 * banner, which services and agents are paused or hidden, the notice on a hidden service's own page, and today's
 * prices. GET /v1/site; the page's script (public/common.js, applySite) puts it in as text, never as markup.
 */
const services = require('../admin/services');
const agentStates = require('../admin/agentStates');
const catalog = require('../payments/catalog');

const KINDS = ['price', 'usd', 'points', 'fee', 'profee_note', 'profee'];

/** Every figure a page can name ({{price:ID}} and the rest; payments/catalog fill()), as it is now. */
function fills() {
  const out = { free_points: catalog.fill('{{free_points}}'), ai_allowance: catalog.fill('{{ai_allowance}}') };
  for (const id of Object.keys(catalog.PRODUCTS)) {
    for (const kind of KINDS) {
      const m = `{{${kind}:${id}}}`;
      const v = catalog.fill(m);
      if (v !== m) out[`${kind}:${id}`] = v;
    }
  }
  return out;
}

function state() {
  const b = require('../admin/banner').current();
  const svc = Object.fromEntries(Object.keys(services.SERVICES).map(id => [id, services.stateNow(id)]));
  // A hidden service's own desk page: out of search (noindex) and a notice saying what's still open there.
  const pages = {};
  for (const [route, id] of Object.entries(services.PAGE_OF)) {
    if (!services.pageHidden(route)) continue;
    const s = services.SERVICES[id];
    pages[route] = { noindex: true, notice: `${s.name.replace(/ \(.*\)$/, '')} is paused for now.${s.open ? ` Still open here: ${s.open}` : ''}` };
  }
  return {
    banner: b ? { text: b.text, level: b.level, ...(b.link ? { link: b.link } : {}) } : null,
    services: svc,
    pages,
    agents: Object.fromEntries(agentStates.all().map(a => [a.id, agentStates.state(a.id)])),
    agent_links: require('./agentPage').list().map(a => ({ slug: a.slug, name: a.name })),
    fills: fills(),
  };
}

module.exports = { state, fills };
