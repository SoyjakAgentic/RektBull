/**
 * Sign in with a Solana wallet ("Sign In With Solana", the same message shape
 * as Sign-In with Ethereum, chain id `mainnet`). Phantom, Solflare and
 * MetaMask's Solana account all sign plain text with `signMessage`; the
 * signature is Ed25519 over the message's UTF-8 bytes, checked here with
 * Node's own crypto: nothing is sent anywhere.
 *
 * As with EVM sign-in, the server writes the whole message and stores it;
 * only a signature of that exact text is accepted.
 */
const crypto = require('crypto');
const env = require('../config/env');
const base58 = require('../lib/base58');

const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex'); // the DER prefix of a raw 32-byte Ed25519 public key

const STATEMENTS = {
  signIn: 'Sign in to RektBull. This signature only proves you own this wallet: it does not move funds or approve anything.',
  link: 'Link this wallet to your RektBull account. This signature only proves you own this wallet: it does not move funds or approve anything.',
};

function buildMessage({ address, nonce, issuedAt, expiresAt, statement = STATEMENTS.signIn, domain = env.siweDomain, uri = env.siweUri }) {
  return [
    `${domain} wants you to sign in with your Solana account:`,
    address,
    '',
    statement,
    '',
    `URI: ${uri}`,
    'Version: 1',
    'Chain ID: mainnet',
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt.toISOString()}`,
    `Expiration Time: ${expiresAt.toISOString()}`,
  ].join('\n');
}

/** The 64 signature bytes, from base64 (as browsers send it) or base58 (as Solana tools print it); null if neither. */
function signatureBytes(signature) {
  const s = String(signature || '').trim();
  try {
    // 64 bytes in base64 always end in "==", which base58 never contains.
    const b = /[+/=]/.test(s) ? Buffer.from(s, 'base64') : base58.decode(s);
    return b.length === 64 ? b : null;
  } catch {
    return null;
  }
}

/**
 * A public key no one can own (sign-in audit SI-6): a point of small order (1, 2, 4 or 8), for which OpenSSL accepts a
 * fixed signature, or an encoding of y that isn't below p. A point's order is fixed by its y here (x only flips its
 * sign): y = 1 (order 1), p - 1 (2), 0 (4), and Y8 or p - Y8 (8), with the sign bit cleared.
 */
const P25519 = 2n ** 255n - 19n;
const Y8 = 2707385501144840649318225287225658788936804267575313519463743609750303402022n;
const SMALL_ORDER_Y = new Set([0n, 1n, P25519 - 1n, Y8, P25519 - Y8]);
function unownable(key) {
  const y = BigInt(`0x${Buffer.from(key).reverse().toString('hex')}`) & ((1n << 255n) - 1n);
  return y >= P25519 || SMALL_ORDER_Y.has(y);
}

/** True when signature is the Solana wallet's Ed25519 signature of message. */
function signedBy(message, signature, wallet) {
  if (!base58.isSolanaAddress(wallet)) return false;
  const sig = signatureBytes(signature);
  if (!sig) return false;
  try {
    const pub = base58.decode(wallet);
    if (pub.length !== 32 || unownable(pub)) return false;
    const key = crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519, pub]), format: 'der', type: 'spki' });
    return crypto.verify(null, Buffer.from(message, 'utf8'), key, sig);
  } catch {
    return false;
  }
}

module.exports = { buildMessage, signedBy, signatureBytes, unownable, STATEMENTS };
