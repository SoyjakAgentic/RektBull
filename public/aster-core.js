/*
 * Aster's request formats and signing (docs/ASTER.md), shared by the Aster page (in the browser, as window.AsterCore)
 * and the server (require). One implementation, so what the tests check is what both use.
 *
 * Aster's v3 API has two kinds of signature, both EIP-712 on the "AsterSignTransaction" domain (version 1, zero
 * verifying contract), as Aster's own demo (asterdex/api-docs, demo/aster-code.py) builds them:
 *   - The user's own wallet signs account changes: ApproveAgent, ApproveBuilder, DelAgent, DelBuilder. Domain chain
 *     id 56; the primary type is the action, its fields are the request's parameters in the order sent, each name's
 *     first letter upper-cased (agentName -> AgentName), typed bool, uint256 (whole numbers) or string. Sent with
 *     signatureChainId=56.
 *   - The trading key (an "agent", approved by the user's wallet) signs everything else: orders, cancels, leverage,
 *     and reading the account. The request's parameters joined as key=value&... (in the order sent) are signed as
 *     Message { msg: string } on chain id 1666 (Aster's own id; 714 on its test network).
 * Every request carries asterChain, user and nonce (microseconds; Aster takes it within 60 seconds of its clock).
 *
 * Nothing here holds a key: callers pass a signer.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('ethers'));
  else root.AsterCore = factory(root.ethers);
})(typeof self !== 'undefined' ? self : this, function (lib) {
  'use strict';
  const ethers = lib.ethers || lib;
  const ZERO = '0x0000000000000000000000000000000000000000';
  const NETWORKS = {
    mainnet: { asterChain: 'Mainnet', chainId: 1666, base: 'https://fapi.asterdex.com' },
    testnet: { asterChain: 'Testnet', chainId: 714, base: 'https://fapi.asterdex-testnet.com' },
  };
  const USER_CHAIN_ID = 56; // the user's own wallet signs account changes on BNB Chain's id
  const AGENT_NAME = 'rektbull-web';
  const AUTO_AGENT_NAME = 'rektbull-auto'; // the name of each grant's own key, for automatic and copy trading (src/aster/agentKeys.js)
  const MAX_AUTO_DAYS = 30;
  const MAX_AGENT_DAYS = 180;
  const MAX_BUILDER_FEE_RATE = '0.001'; // Aster's cap on a futures builder's rate (0.1%)

  /** What may appear in a key or value: Aster's demo joins values without URL-encoding, so only plain characters
   * (commas and slashes for an IP list such as 203.0.113.7,198.51.100.0/24). */
  const SAFE_KEY = /^[A-Za-z0-9._-]*$/;
  const SAFE = /^[A-Za-z0-9._,/-]*$/;
  const net = name => NETWORKS[name === 'testnet' ? 'testnet' : 'mainnet'];

  let last = 0;
  /** A nonce in microseconds, never the same twice from this page or process. */
  function nonce(now = Date.now()) {
    let n = now * 1000;
    if (n <= last) n = last + 1;
    last = n;
    return n;
  }

  /** key=value&… in the order given, the exact string a trading key signs. */
  function query(params) {
    return Object.entries(params).map(([k, v]) => {
      const s = String(v);
      if (!SAFE_KEY.test(k) || !SAFE.test(s)) throw new Error(`Aster: "${k}" holds characters that can't be sent as they are`);
      return `${k}=${s}`;
    }).join('&');
  }

  /* ── signed by the trading key ── */

  /** The parameters as sent and the string to sign: the request's own, then asterChain, user, signer and nonce. */
  function agentRequest(params, { user, signer, network, at } = {}) {
    const all = { ...params, asterChain: net(network).asterChain, user: String(user).toLowerCase(), signer: String(signer).toLowerCase(), nonce: at || nonce() };
    return { params: all, msg: query(all) };
  }
  const agentTypedData = (msg, network) => ({
    domain: { name: 'AsterSignTransaction', version: '1', chainId: net(network).chainId, verifyingContract: ZERO },
    types: { Message: [{ name: 'msg', type: 'string' }] },
    primaryType: 'Message',
    message: { msg },
  });
  /** Signs with an ethers Wallet (the trading key). Returns the full request string, signature last. */
  async function signAgent(wallet, params, opts) {
    const { msg } = agentRequest(params, { ...opts, signer: wallet.address });
    const t = agentTypedData(msg, opts?.network);
    const signature = await wallet.signTypedData(t.domain, t.types, t.message);
    return `${msg}&signature=${signature}`;
  }

  /* ── signed by the user's own wallet ── */

  const cap = k => k.slice(0, 1).toUpperCase() + k.slice(1);
  const typeOf = v => (typeof v === 'boolean' ? 'bool' : Number.isInteger(v) ? 'uint256' : 'string');

  /** The parameters as sent (the action's own, then asterChain, user, nonce) and the EIP-712 data the wallet signs. */
  function userRequest(action, params, { user, network, at } = {}) {
    const all = { ...params, asterChain: net(network).asterChain, user: String(user).toLowerCase(), nonce: at || nonce() };
    for (const [k, v] of Object.entries(all)) if (!SAFE_KEY.test(k) || !SAFE.test(String(v))) throw new Error(`Aster: "${k}" holds characters that can't be sent as they are`);
    const typed = {
      domain: { name: 'AsterSignTransaction', version: '1', chainId: USER_CHAIN_ID, verifyingContract: ZERO },
      types: { [action]: Object.entries(all).map(([k, v]) => ({ name: cap(k), type: typeOf(v) })) },
      primaryType: action,
      message: Object.fromEntries(Object.entries(all).map(([k, v]) => [cap(k), typeof v === 'number' ? String(v) : v])),
    };
    return { params: all, typed };
  }
  /** The typed data as a wallet's eth_signTypedData_v4 takes it (with EIP712Domain). */
  const forWallet = typed => JSON.stringify({
    ...typed,
    types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], ...typed.types },
  });
  /** The request body: the parameters, then the signature and signatureChainId. */
  const userBody = (params, signature) => `${query(params)}&signature=${signature}&signatureChainId=${USER_CHAIN_ID}`;
  /** Who signed a user request (for the server's check), from its parameters as sent. */
  function recoverUser(action, params) {
    const { signature, signatureChainId, ...rest } = params;
    const typed = {
      domain: { name: 'AsterSignTransaction', version: '1', chainId: Number(signatureChainId), verifyingContract: ZERO },
      types: { [action]: Object.entries(rest).map(([k, v]) => ({ name: cap(k), type: typeOfSent(k, v) })) },
      message: Object.fromEntries(Object.entries(rest).map(([k, v]) => [cap(k), typeOfSent(k, v) === 'bool' ? v === 'true' : v])),
    };
    return ethers.verifyTypedData(typed.domain, typed.types, typed.message, signature).toLowerCase();
  }
  // As sent, everything is text: these fields are the whole numbers and true/false the wallet signed as such.
  const UINT = new Set(['expired', 'nonce']);
  const BOOL = new Set(['canSpotTrade', 'canPerpTrade', 'canWithdraw']);
  const typeOfSent = k => (UINT.has(k) ? 'uint256' : BOOL.has(k) ? 'bool' : 'string');

  /* ── the account changes RektBull asks a wallet to sign ── */

  /** A trading key that can trade perps and nothing else: no spot, never withdraw, no IP list (the browser's address changes). */
  const approveAgentParams = ({ agentAddress, expired, name = AGENT_NAME, ipWhitelist = '' }) => ({
    agentName: name, agentAddress: String(agentAddress).toLowerCase(), ipWhitelist: String(ipWhitelist), expired: Number(expired),
    canSpotTrade: false, canPerpTrade: true, canWithdraw: false,
  });
  const approveBuilderParams = ({ builder, maxFeeRate, builderName = 'RektBull' }) => ({ builder: String(builder).toLowerCase(), maxFeeRate: String(maxFeeRate), builderName });
  const delAgentParams = ({ agentAddress }) => ({ agentAddress: String(agentAddress).toLowerCase() });
  const delBuilderParams = ({ builder }) => ({ builder: String(builder).toLowerCase() });
  const updateBuilderParams = ({ builder, maxFeeRate }) => ({ builder: String(builder).toLowerCase(), maxFeeRate: String(maxFeeRate) });

  /* ── the terms of automatic trading (docs/ASTER.md, "Automatic and copy trading") ── */

  // What the user's own wallet signs for one grant's key, once, next to its ApproveAgent: an EIP-712 message Aster
  // never sees. RektBull's signing service checks every automatic request against these (src/signer/aster.js), on its
  // own reads, never against what RektBull's database says.
  const TERMS_DOMAIN_NAME = 'RektBull Aster automatic trading';
  const TERMS_VENUE = 'Aster perps';
  const TERMS_TYPES = {
    AsterAutoTradingTerms: [
      { name: 'venue', type: 'string' }, { name: 'account', type: 'address' }, { name: 'agent', type: 'address' },
      { name: 'validUntil', type: 'uint64' }, { name: 'maxTradeUsd', type: 'uint64' }, { name: 'maxDayUsd', type: 'uint64' },
      { name: 'maxLeverage', type: 'uint8' }, { name: 'markets', type: 'string' },
      { name: 'thinMarkets', type: 'bool' }, { name: 'issuedAt', type: 'uint64' },
    ],
  };
  /** The terms as they're signed: markets are Aster symbols, upper case, sorted, joined by commas ("" for any market the
   *  rules allow). Times are in milliseconds, dollars whole. */
  function termsMessage(t) {
    const markets = Array.isArray(t.markets)
      ? [...new Set(t.markets.map(m => String(m).toUpperCase()))].sort().join(',')
      : String(t.markets || '').toUpperCase();
    return {
      venue: String(t.venue), account: ethers.getAddress(t.account), agent: ethers.getAddress(t.agent),
      validUntil: Number(t.validUntil), maxTradeUsd: Number(t.maxTradeUsd), maxDayUsd: Number(t.maxDayUsd),
      maxLeverage: Number(t.maxLeverage), markets, thinMarkets: t.thinMarkets === true, issuedAt: Number(t.issuedAt),
    };
  }
  /** The typed data the user's wallet signs, on whichever chain the wallet is on (chainId). */
  const termsTypedData = (t, chainId) => ({ domain: { name: TERMS_DOMAIN_NAME, version: '1', chainId: Number(chainId) }, types: TERMS_TYPES, primaryType: 'AsterAutoTradingTerms', message: termsMessage(t) });
  /** Who signed the terms (lower case). */
  function recoverTerms(t, chainId, signature) {
    const d = termsTypedData(t, chainId);
    return ethers.verifyTypedData(d.domain, d.types, d.message, signature).toLowerCase();
  }

  /* ── numbers as Aster takes them ── */

  const decimalsOf = step => { const s = String(step); if (!s.includes('.')) return 0; return s.replace(/0+$/, '').split('.')[1]?.length || 0; };
  /** Rounded down to a multiple of step (a lot size or tick), as a plain decimal string. */
  function toStep(value, step) {
    const d = decimalsOf(step);
    const units = BigInt(Math.round(Number(step) * 10 ** d));
    const v = BigInt(Math.floor(Number(value) * 10 ** d + 1e-9));
    const q = (v / units) * units;
    const s = q.toString().padStart(d + 1, '0');
    return d ? `${s.slice(0, -d)}.${s.slice(-d)}`.replace(/\.?0+$/, '') : s;
  }

  return {
    NETWORKS, USER_CHAIN_ID, AGENT_NAME, AUTO_AGENT_NAME, MAX_AUTO_DAYS, MAX_AGENT_DAYS, MAX_BUILDER_FEE_RATE, ZERO,
    nonce, query, agentRequest, agentTypedData, signAgent, userRequest, forWallet, userBody, recoverUser,
    approveAgentParams, approveBuilderParams, updateBuilderParams, delAgentParams, delBuilderParams, toStep, decimalsOf,
    TERMS_DOMAIN_NAME, TERMS_VENUE, TERMS_TYPES, termsMessage, termsTypedData, recoverTerms,
  };
});
