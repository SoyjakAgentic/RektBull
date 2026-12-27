/**
 * GoPlus's phishing site list (free, keyless; counted by providers/usage and
 * cached). Token checks call GoPlus from services/tokenRisk.js.
 */
const axios = require('axios');
const { track } = require('./usage');
const { cached } = require('../lib/cache');

const BASE = 'https://api.gopluslabs.io/api';

/** The result of a GoPlus call; code 2 ("partial data obtained") still answers, marked partial. */
async function get(path, params) {
  const data = await track('goplus', async () => (await axios.get(`${BASE}${path}`, { params, timeout: 15000 })).data);
  if (data?.code !== 1 && data?.code !== 2) throw new Error(`GoPlus: ${data?.message || 'no answer'}`);
  const result = data.result;
  if (data.code === 2 && result && typeof result === 'object') Object.defineProperty(result, 'partial', { value: true });
  return result;
}

const flag = v => (v === 1 || v === '1' ? true : v === 0 || v === '0' ? false : null);

/** Whether GoPlus lists a website as phishing. Keyed by the site's origin, cached an hour. */
async function phishingSite(origin) {
  return cached(`goplus:phishing_site:${origin}`, 60 * 60, async () => {
    const r = await get('/v1/phishing_site', { url: origin });
    return { source: 'GoPlus phishing site list', phishing: flag(r?.phishing_site) === true };
  });
}

module.exports = { phishingSite };
