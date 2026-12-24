/**
 * Text with every URL and anything written as a key taken out, before it leaves a service or is kept where a user can
 * see it: an RPC provider's URL carries its key in the path, and ethers puts the request's URL in its errors (the
 * checks audit, CK2-8).
 */
function scrubUrls(text) {
  return String(text ?? '')
    .replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi, '[URL]')
    .replace(/(api[-_]?key|apikey|token|key)([=:])[^\s&"',]+/gi, '$1$2[key]');
}

/** An error's message, short (ethers' shortMessage when it has one) and scrubbed. */
const safeMessage = err => scrubUrls(err?.shortMessage || err?.message || err);

module.exports = { scrubUrls, safeMessage };
