/**
 * CoW Protocol's order book (api.cow.fi): quotes, placing a signed order, its status, its trades, and cancelling it.
 * Docs read 1 December 2026 (docs.cow.fi, "Order book API"); no key needed.
 *   POST   /{chain}/api/v1/quote             a price for an order, with the appData it will carry
 *   POST   /{chain}/api/v1/orders            a signed order (the full appData JSON goes with it); answers its uid
 *   GET    /{chain}/api/v1/orders/{uid}      the order and its status (presignaturePending, open, fulfilled, cancelled, expired)
 *   GET    /{chain}/api/v1/trades?orderUid=  its fills, with their transaction hashes
 *   DELETE /{chain}/api/v1/orders            an off-chain cancellation the owner signed (EIP-712 OrderCancellations)
 * An error answers { errorType, description }: it's thrown as a CowError with both.
 */
const axios = require('axios');
const env = require('../config/env');
const { track } = require('./usage');

class CowError extends Error {
  constructor(status, errorType, description) {
    super(description || errorType || `CoW's order book answered ${status}`);
    Object.assign(this, { status, errorType: errorType || null, isCowError: true });
  }
}

// Tests replace this to avoid the network: (method, path, { body, params }) => data.
let transport = async (method, path, { body, params } = {}) => track('cow', async () => {
  try {
    return (await axios.request({ method, url: `${env.cowApiUrl}${path}`, data: body, params, headers: { 'content-type': 'application/json' }, timeout: 20000 })).data;
  } catch (err) {
    if (err.response) throw new CowError(err.response.status, err.response.data?.errorType, err.response.data?.description);
    throw err;
  }
});
const setTransport = fn => { transport = fn; };

const base = slug => `/${slug}/api/v1`;
const quote = (slug, body) => transport('POST', `${base(slug)}/quote`, { body });
const postOrder = (slug, body) => transport('POST', `${base(slug)}/orders`, { body });
const order = (slug, uid) => transport('GET', `${base(slug)}/orders/${uid}`);
const trades = (slug, uid) => transport('GET', `${base(slug)}/trades`, { params: { orderUid: uid } });
const cancel = (slug, body) => transport('DELETE', `${base(slug)}/orders`, { body });

module.exports = { quote, postOrder, order, trades, cancel, setTransport, CowError };
