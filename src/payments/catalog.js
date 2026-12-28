/**
 * The fees RektBull takes outside the trade desks' own (docs/PAYMENTS.md), and
 * what an admin may change about them. Each is a share of what the user
 * receives, in a transfer the user signs next to it: nothing is sold here, and
 * nothing is charged for a check or a report.
 */
const settings = require('../admin/settings');

/** What an admin may change in the admin panel (/admin), within these limits. Anything else is fixed here. */
const LIMITS = { fee_bps: [0, 1000] }; // at most 10%

const PRODUCTS = {
  // Find money. When RektBull prepares a claim, a share of the claimed tokens
  // goes to RektBull's fee wallet in a plain transfer the user signs next to
  // the claim (no approval; RektBull holds nothing). Checking is free;
  // claiming directly on the project's site is too.
  airdrop_claim: {
    kind: 'fee',
    title: 'Claim fee',
    description: 'Checking for unclaimed airdrops and rewards is free. Claim through RektBull and a share of what you receive is sent to RektBull in a separate transfer you sign with the claim. Free when the tokens can\'t be transferred yet, and free if you claim on the project\'s own site.',
    fee_bps: 500, // 5% (the owner, 23 November 2026)
  },
  // Polymarket winnings redeemed through RektBull: a share of the PROFIT (what the
  // redemption pays minus what the redeemed shares cost) goes to RektBull in a
  // pUSD transfer in the same batch the user signs, so it's paid only if the
  // redemption goes through. Nothing on a loss; redeeming on polymarket.com is free.
  polymarket_profit: {
    kind: 'fee',
    title: 'Polymarket profit share',
    description: 'When you redeem Polymarket winnings through RektBull, 10% of the profit (what the redemption pays minus what those shares cost you) is sent to RektBull in the same transaction you sign. Nothing is taken on a loss.',
    fee_bps: 1000,
  },
};

/** The fields of a product an admin may change. */
const editable = id => (PRODUCTS[id] ? ['fee_bps'] : []);

/** A fee as charged now: its default here, with any rate an admin set. */
function product(id) {
  const p = PRODUCTS[id];
  if (!p) throw Object.assign(new Error(`unknown product ${id}`), { status: 400 });
  const set = settings.get(`price:${id}`) || {};
  return { id, ...p, ...(Number.isInteger(set.fee_bps) ? { fee_bps: set.fee_bps } : {}) };
}

const refused = message => Object.assign(new Error(message), { status: 400 });

/** Checks an admin's new rate for a fee; returns what to store (only what differs from the default), or null. */
function checkPrice(id, input) {
  const p = PRODUCTS[id];
  if (!p) throw Object.assign(new Error(`unknown product ${id}`), { status: 404 });
  const unknown = Object.keys(input).filter(k => k !== 'fee_bps');
  if (unknown.length) throw refused(`${p.title}: only fee_bps can be changed here (not ${unknown.join(', ')}).`);
  if (!('fee_bps' in input)) throw refused('Nothing to change: send fee_bps.');
  const [lo, hi] = LIMITS.fee_bps;
  if (!Number.isInteger(input.fee_bps) || input.fee_bps < lo || input.fee_bps > hi) throw refused(`fee_bps must be a whole number from ${lo / 100}% to ${hi / 100}%.`);
  return input.fee_bps === p.fee_bps ? null : { fee_bps: input.fee_bps };
}

/** Everything the admin panel shows for fees: defaults, what's set now, and what can change. */
function adminPrices() {
  return {
    products: Object.keys(PRODUCTS).map(id => ({
      id, kind: PRODUCTS[id].kind, title: PRODUCTS[id].title, editable: editable(id),
      defaults: { fee_bps: PRODUCTS[id].fee_bps }, current: { fee_bps: product(id).fee_bps }, changed: !!settings.get(`price:${id}`),
      limits: { fee_bps: LIMITS.fee_bps },
    })),
  };
}

/** Puts today's fees into page text: {{fee:id}} "5%". Anything else is left as it is. */
function fill(text) {
  return String(text).replace(/\{\{fee:([a-z0-9_]+)\}\}/g, (m, id) => (PRODUCTS[id] ? `${product(id).fee_bps / 100}%` : m));
}

function publicCatalog() {
  return Object.keys(PRODUCTS).map(id => {
    const p = product(id);
    return { id, kind: p.kind, title: p.title, description: p.description, fee_bps: p.fee_bps };
  });
}

module.exports = { PRODUCTS, product, publicCatalog, fill, editable, checkPrice, adminPrices };
