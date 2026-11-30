/**
 * LI.FI (li.quest): cross-chain swap quotes and their status. Docs read 30 November 2026:
 *   GET /v1/quote (integrator, fee as a fraction, allowBridges), GET /v1/status, GET /v1/integrators/{id}
 * Without an API key LI.FI allows 200 requests per 2 hours; with one (x-lifi-api-key), 200 a minute.
 * The integrator fee is paid onchain at execution, by LI.FI's FeeForwarder, to the fee wallet set
 * on LI.FI's partner portal (portal.li.fi); until that's set, a quote with a fee is refused (code 1011).
 */
const axios = require('axios');
const env = require('../config/env');
const { track } = require('./usage');

const URL = 'https://li.quest';
const headers = () => (env.lifiApiKey ? { 'x-lifi-api-key': env.lifiApiKey } : {});

// Tests replace this to avoid the network: (path, params) => data.
let transport = async (path, params) => track('lifi', async () => (await axios.get(`${URL}${path}`, { params, headers: headers(), timeout: 20000 })).data);
const setTransport = fn => { transport = fn; };

const quote = params => transport('/v1/quote', params);
const status = params => transport('/v1/status', params);
const integrator = id => transport(`/v1/integrators/${encodeURIComponent(id)}`, {});

module.exports = { quote, status, integrator, setTransport, URL };
