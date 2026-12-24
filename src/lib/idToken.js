/**
 * The claims of a Google ID token, read without checking its signature: for a private Cloud Run service, which has
 * checked the one token it was given before a request gets here (src/routes/signer.js, src/routes/checks.js). Null when
 * it can't be read.
 */
function claimsOf(raw) {
  const part = String(raw || '').replace(/^Bearer\s+/i, '').split('.')[1];
  if (!part) return null;
  try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); } catch { return null; }
}

module.exports = { claimsOf };
