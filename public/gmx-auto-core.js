/*
 * RektBull's terms for automatic trading on GMX (docs/GMX.md, "Automatic trading"), shared by the GMX page (in the
 * browser, as window.GMXAutoCore) and the server (require): what the user's own wallet signs for one grant's key, and
 * how a signature is checked. One implementation, so what the page asks the wallet to sign is what the signing service
 * checks (src/signer/gmxTerms.js).
 *
 * The terms are an EIP-712 message GMX never sees: GMX holds the key only to its subaccount rules (src/gmx/subaccount.js);
 * the signing service holds it to these, on its own reads (src/signer/gmx.js). Nothing here holds a key.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('ethers'));
  else root.GMXAutoCore = factory(root.ethers);
})(typeof self !== 'undefined' ? self : this, function (lib) {
  'use strict';
  const ethers = lib.ethers || lib;

  const DOMAIN_NAME = 'RektBull GMX automatic trading';
  const VENUE = 'GMX Arbitrum';
  const TYPES = {
    GmxAutoTradingTerms: [
      { name: 'venue', type: 'string' }, { name: 'account', type: 'address' }, { name: 'subaccount', type: 'address' },
      { name: 'validUntil', type: 'uint64' }, { name: 'maxTradeUsd', type: 'uint64' }, { name: 'maxDayUsd', type: 'uint64' },
      { name: 'maxLeverage', type: 'uint8' }, { name: 'markets', type: 'string' },
      { name: 'thinMarkets', type: 'bool' }, { name: 'issuedAt', type: 'uint64' },
    ],
  };
  /** The terms as they're signed: every field in its own type; markets are GMX market addresses, lower case, sorted,
   *  joined by commas ("" for any market the rules allow). Times are in milliseconds. */
  function message(t) {
    const markets = Array.isArray(t.markets)
      ? [...new Set(t.markets.map(m => String(m).toLowerCase()))].sort().join(',')
      : String(t.markets || '').toLowerCase();
    return {
      venue: String(t.venue), account: ethers.getAddress(t.account), subaccount: ethers.getAddress(t.subaccount),
      validUntil: Number(t.validUntil), maxTradeUsd: Number(t.maxTradeUsd), maxDayUsd: Number(t.maxDayUsd),
      maxLeverage: Number(t.maxLeverage), markets, thinMarkets: t.thinMarkets === true, issuedAt: Number(t.issuedAt),
    };
  }
  /** The typed data the user's wallet signs, on whichever chain the wallet is on (chainId). */
  function typedData(t, chainId) {
    return { domain: { name: DOMAIN_NAME, version: '1', chainId: Number(chainId) }, types: TYPES, primaryType: 'GmxAutoTradingTerms', message: message(t) };
  }
  /** Who signed the terms (lower case). signature: 65 bytes, hex. */
  function recover(t, chainId, signature) {
    const d = typedData(t, chainId);
    return ethers.verifyTypedData(d.domain, d.types, d.message, signature).toLowerCase();
  }

  return { DOMAIN_NAME, VENUE, TYPES, message, typedData, recover };
});
