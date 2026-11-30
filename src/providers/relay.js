/**
 * Relay (relay.link): cross-chain swap quotes, their status, and RektBull's
 * app fee balance and claim. Docs read 30 November 2026:
 *   POST /quote/v3 (needs an API key: x-api-key, from dashboard.relay.link; 401 without one)
 *   GET  /intents/status/v3?requestId=
 *   GET  /app-fees/{wallet}/balances
 *   POST /app-fees/{wallet}/claim, then the signed step's own POST (/execute/permits?signature=)
 * App fees build up as an off-chain balance at Relay (USDC, or the fee currency of the route),
 * claimed by a signature from the fee wallet itself (EIP-191).
 */
const axios = require('axios');
const env = require('../config/env');
const { track } = require('./usage');

const URL = 'https://api.relay.link';
const headers = () => (env.relayApiKey ? { 'x-api-key': env.relayApiKey } : {});

// Tests replace this to avoid the network: (method, path, { body, params }) => data.
let transport = async (method, path, { body, params } = {}) => track('relay', async () => (await axios.request({
  method, url: `${URL}${path}`, data: body, params, headers: { 'content-type': 'application/json', ...headers() }, timeout: 15000,
})).data);
const setTransport = fn => { transport = fn; };

const configured = () => !!env.relayApiKey;
const quote = body => transport('POST', '/quote/v3', { body });
const status = requestId => transport('GET', '/intents/status/v3', { params: { requestId } });
const feeBalances = wallet => transport('GET', `/app-fees/${wallet}/balances`);
const claim = (wallet, body) => transport('POST', `/app-fees/${wallet}/claim`, { body });
/** The signed step's own POST: only ever Relay's permit endpoint, with the signature as Relay's SDK sends it. */
function postSigned(endpoint, body, signature) {
  if (endpoint !== '/execute/permits') throw new Error(`Relay asked to post a signature to ${endpoint}, not /execute/permits: not sending it.`);
  return transport('POST', endpoint, { body, params: { signature } });
}

module.exports = { quote, status, feeBalances, claim, postSigned, configured, setTransport, URL };
