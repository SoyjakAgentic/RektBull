/**
 * Where a token links: its token page (/token, src/services/tokenPage.js), on the chains that page covers. A token on
 * any other chain (Optimism, Polygon) has no page to open, so it gets no link (null) rather than one to an empty form
 * (#257 review).
 */
const PAGE_CHAINS = { base: 'Base', ethereum: 'Ethereum', arbitrum: 'Arbitrum', bsc: 'BNB Chain', solana: 'Solana' };

const hasPage = chain => Object.hasOwn(PAGE_CHAINS, String(chain || ''));
const tokenLink = (chain, token) => (hasPage(chain) && token ? `/token?chain=${encodeURIComponent(chain)}&token=${encodeURIComponent(token)}` : null);

module.exports = { PAGE_CHAINS, hasPage, tokenLink };
