/**
 * How the trade service (and the API, for a user's signed terms) reach the signing service (SERVICE_ROLE=signer): a
 * private Cloud Run service only their accounts may call (Cloud Run checks the ID token; the service checks it names one
 * of SIGNER_CALLERS too). In local development and tests, where one process runs every role and no SIGNER_SERVICE_URL is
 * set, the call is made in the same process.
 *
 * The trade service never signs with a Hyperliquid agent key, a GMX subaccount key or an Aster key itself: in production it has no
 * permission to.
 */
const axios = require('axios');
const env = require('../config/env');

const METADATA = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity';
let token = { value: null, until: 0, audience: null };

async function idToken(audience) {
  if (token.value && token.audience === audience && Date.now() < token.until) return token.value;
  const r = await axios.get(METADATA, { params: { audience }, headers: { 'Metadata-Flavor': 'Google' }, timeout: 5000 });
  token = { value: String(r.data), until: Date.now() + 50 * 60_000, audience };
  return token.value;
}

/** The signing service couldn't be asked (not set up, or no answer): nothing was signed. */
class SignerUnavailable extends Error {
  constructor(m) { super(m); this.status = 503; this.code = 'signer_unavailable'; }
}
/** The signing service refused: its reason, its code and the checks it ran. */
class SignerRefused extends Error {
  constructor(m, code, status, checks, extra) { super(m); this.code = code || 'signer_refused'; this.status = status || 422; this.checks = checks || []; this.refused = true; if (extra) this.aster = extra; }
}

async function call(path, body, local) {
  if (!env.signerServiceUrl) {
    if (env.serviceRole !== 'all') throw new SignerUnavailable('the signing service isn\'t set up (SIGNER_SERVICE_URL), so nothing was signed');
    try {
      return await local(body);
    } catch (err) {
      if (err.status && err.status < 500) throw new SignerRefused(err.message, err.code, err.status, err.checks, err.aster);
      throw new SignerUnavailable(`the signing service couldn't answer: ${err.message}`);
    }
  }
  try {
    const r = await axios.post(`${env.signerServiceUrl}${path}`, body, { headers: { authorization: `Bearer ${await idToken(env.signerServiceUrl)}` }, timeout: 30_000 });
    return r.data;
  } catch (err) {
    const d = err.response?.data;
    if (err.response && err.response.status < 500 && d?.error) throw new SignerRefused(d.error, d.code, err.response.status, d.checks, d.aster);
    throw new SignerUnavailable(`the signing service didn't answer: ${d?.error || err.message}`);
  }
}

const policy = () => require('./policy');
/** Asks for an action to be signed: { payload, checks }. */
const sign = req => call('/internal/signer/hl/sign', req, b => policy().sign(b));
/** Sends terms the user just signed: { stored, terms }. */
const sendTerms = body => call('/internal/signer/hl/terms', body, b => policy().receiveTerms(b));
const keystore = () => require('./keystore');
/** Asks for a grant's agent key to be made and kept sealed: { key_id, address } (signer/keystore.js). */
const makeKey = ({ key_id, account_id }) => call('/internal/signer/hl/keys', { key_id, account_id }, b => keystore().make({ ...b, venue: 'hyperliquid' }));
/** Asks for an agent key to be shredded: { key_id, shredded }. */
const shredKey = ({ key_id, account_id, reason }) => call('/internal/signer/hl/keys/shred', { key_id, account_id, reason }, b => keystore().shred({ ...b, venue: 'hyperliquid' }));

const gmx = () => require('./gmx');
/** GMX automatic trading (signer/gmx.js): an Arbitrum transaction signed and sent there ({ tx_hash, sent, checks }), sent again only by it, and terms, keys as above. */
/** An HSM agent key's end, recorded before its KMS version is disabled: enabling it again never brings it back. */
const endHsmKey = ({ key_version, why }) => call('/internal/signer/hl/keys/end', { key_version, why }, b => policy().endHsmKey(b));

const gmxSign = req => call('/internal/signer/gmx/sign', req, b => gmx().sign(b));
const gmxRebroadcast = ({ subaccount, tx_hash }) => call('/internal/signer/gmx/rebroadcast', { subaccount, tx_hash }, b => gmx().rebroadcast(b));
const gmxIntent = ({ subaccount, intent }) => call('/internal/signer/gmx/intent', { subaccount, intent }, b => gmx().signedIntent(b));
const gmxSendTerms = body => call('/internal/signer/gmx/terms', body, b => gmx().receiveTerms(b));
const gmxMakeKey = ({ key_id, account_id }) => call('/internal/signer/gmx/keys', { key_id, account_id }, b => keystore().make({ ...b, venue: 'gmx' }));
const gmxShredKey = ({ key_id, account_id, reason }) => call('/internal/signer/gmx/keys/shred', { key_id, account_id, reason }, b => keystore().shred({ ...b, venue: 'gmx' }));

const asterSigner = () => require('./aster');
/**
 * Aster automatic trading (signer/aster.js): the request checked, signed and SENT by the signing service: { answer, checks }.
 * A refusal by Aster itself comes back as a SignerRefused with code 'aster_refused' and `aster` ({ code, status }):
 * nothing was placed. No answer (SignerUnavailable) may mean it was sent.
 */
// A read the trade service makes for a close says so: the signing service counts it as protective too (#247 review).
const asterSend = req => call('/internal/signer/aster/send', { ...req, ...(require('../providers/usage').isProtective() ? { protective: true } : {}) }, b => asterSigner().send(b));
const asterSendHeld = ({ held, go }) => call('/internal/signer/aster/send-held', { held, go: go === true }, b => asterSigner().sendHeld(b));
const asterSendTerms = body => call('/internal/signer/aster/terms', body, b => asterSigner().receiveTerms(b));
const asterMakeKey = ({ key_id, account_id }) => call('/internal/signer/aster/keys', { key_id, account_id }, b => keystore().make({ ...b, venue: 'aster' }));
const asterEndKey = ({ key_id, account_id }) => call('/internal/signer/aster/keys/end', { key_id, account_id }, b => asterSigner().endKey(b));
const asterShredKey = ({ key_id, account_id, reason }) => call('/internal/signer/aster/keys/shred', { key_id, account_id, reason }, b => keystore().shred({ ...b, venue: 'aster' }));

module.exports = { sign, sendTerms, makeKey, shredKey, endHsmKey, gmxSign, gmxRebroadcast, gmxIntent, gmxSendTerms, gmxMakeKey, gmxShredKey, asterSend, asterSendHeld, asterSendTerms, asterMakeKey, asterEndKey, asterShredKey, SignerUnavailable, SignerRefused, _reset: () => { token = { value: null, until: 0, audience: null }; } };
