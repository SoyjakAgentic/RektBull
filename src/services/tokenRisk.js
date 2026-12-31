/**
 * Token contract risk scan, ported from soyjak-agentic
 * (backend/src/services/tokenRisk.js, ADMIN_SETUP.md §655 and §664 there).
 *
 * What changed in the port: providers come from src/providers (RPC with
 * fallback, Etherscan then Blockscout, every call counted against its free
 * plan), keys come from env, and Robinhood Chain is not covered yet.
 *
 * The checks, each from a source it names:
 *   EVM (each chain in providers/chains.js: ethereum, base, arbitrum, optimism, polygon, bsc, and the Trade desk's
 *   robinhood, hyperevm, avalanche, monad, arc, unichain; GoPlus doesn't cover hyperevm):
 *     - source: verified on the explorer, its name, whether it's a proxy;
 *     - owner: owner(), and whether ownership is renounced (RPC);
 *     - who holds the powers: the owner, a pending owner, and each
 *       AccessControl role's holders (the explorer's RoleGranted and
 *       RoleRevoked logs, each confirmed with hasRole), each read as a plain
 *       wallet, a Safe and its threshold, a timelock and its delay, or
 *       another contract;
 *     - upgradeable: the ERC-1967 implementation slot (RPC);
 *     - powers: owner functions in the verified ABI (mint, pause, blacklist,
 *       fees, limits, a trading switch);
 *     - trading: buy and sell tax, and a sell straight back after a small
 *       buy (0x quotes; needs ZEROEX_API_KEY, which has a free plan);
 *     - GoPlus: its honeypot, tax and owner-power flags, holders and LP
 *       holders, as a second source; where it disagrees with ours, both
 *       are reported. Kept as long as the scan; skipped for a minute after
 *       five failures in a row (lib/breaker.js). On a Trade desk click it's
 *       waited for only TOKEN_CHECK_GOPLUS_MARGIN_MS once our own checks are
 *       done (`fast`); the read goes on, and the next check has it;
 *     - when GoPlus didn't answer: RektBull's own read of the largest holders
 *       (Blockscout's holder list, each holder's code and the supply from the
 *       RPC) and, where it's on, Honeypot.is's simulated buy and sale
 *       (docs/TOKEN_CHECKS.md);
 *     - the deployed bytecode (RPC): the function selectors of known owner
 *       powers in its code (and its implementation's), flagged when the
 *       source can't be read; verified, the ABI says the same, by name.
 *   Solana:
 *     - mint and freeze authority; Token-2022 extensions (transfer fee,
 *       permanent delegate, transfer hook, frozen-by-default accounts);
 *     - the 20 largest holders;
 *     - a sell straight back after a small buy (Jupiter);
 *     - RugCheck's risk summary, only if it was read ahead of time
 *       (providers/rugcheck.js; added by dueDiligence.quickCheck).
 * A check that couldn't run says why (no key, chain not covered). Every flag
 * carries a severity and its source; the verdict is the worst flag, and is
 * "incomplete" when the checks that decide sellability didn't run.
 */
const axios = require('axios');
const { ethers } = require('ethers');
const env = require('../config/env');
const { explorerGet } = require('../providers/explorer');
const rpc = require('../providers/rpc');
const { EVM } = require('../providers/chains');
const { track } = require('../providers/usage');
const cache = require('../lib/cache');
const breaker = require('../lib/breaker');

const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const DEAD = new Set(['0x0000000000000000000000000000000000000000', '0x000000000000000000000000000000000000dead']);
const IMPLEMENTATION_SLOT = ethers.toBeHex(BigInt(ethers.id('eip1967.proxy.implementation')) - 1n, 32);

/** The EVM chains: 0x and GoPlus chain ids, and the size of the probe buy. */
const EVM_CHAINS = EVM;
const SCAN_CHAINS = [...Object.keys(EVM_CHAINS), 'solana'];

const WSOL = 'So11111111111111111111111111111111111111112';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const SOL_PROBE_LAMPORTS = 100_000_000n; // 0.1 SOL

/**
 * Owner powers, by function name in the verified ABI. A function that exists
 * is a power someone may hold; the source says who. Views don't count.
 */
const POWERS = {
  mint:      /^(mint|_?mintTo|mintFor|issue|increaseSupply)$/i,
  balances:  /^(setBalance|setBalances|setBalanceOf)$/i,
  pause:     /^(pause|unpause|setPaused|pauseTrading|setPause)$/i,
  blacklist: /(black|block|deny)list|^(set|add|remove)Bots?$|^setBot|blacklisted|^ban/i,
  fees:      /^(set|update|change)\w*(fee|tax)/i,
  limits:    /^(set|update|change)\w*(maxTx|maxWallet|maxTransaction|maxSell|maxBuy|limit)/i,
  trading:   /^(enable|open|start|set|toggle)\w*trading/i,
};

const pct = bps => (bps === null || bps === undefined ? null : Math.round(Number(bps)) / 100);
const isAddr = a => /^0x[0-9a-fA-F]{40}$/.test(String(a || ''));

const evmRpc = (chain, method, params) => rpc.evmRpc(chain, method, params);

async function zeroExKey() {
  return env.zeroExApiKey || null;
}

async function zeroExPrice(key, params) {
  return track('0x', async () => (await axios.get('https://api.0x.org/swap/allowance-holder/price', {
    params, headers: { '0x-api-key': key, '0x-version': 'v2' }, timeout: 15000,
  })).data);
}

/** Buy with the probe, sell straight back: taxes, and whether it can be sold at all. */
async function evmTrading(chain, token) {
  const key = await zeroExKey();
  if (!key) return { not_checked: 'no 0x API key (ZEROEX_API_KEY)' };
  const c = EVM_CHAINS[chain];
  try {
    const buy = await zeroExPrice(key, { chainId: c.chainId, sellToken: NATIVE, buyToken: token, sellAmount: c.probe });
    if (buy.liquidityAvailable === false || !buy.buyAmount) return { source: '0x quote', probe: c.probeLabel, buyable: false, sellable: null, note: '0x found no liquidity to buy it' };
    const meta = buy.tokenMetadata?.buyToken || {};
    let back = null;
    try {
      const sell = await zeroExPrice(key, { chainId: c.chainId, sellToken: token, buyToken: NATIVE, sellAmount: String(buy.buyAmount) });
      back = sell.liquidityAvailable === false || !sell.buyAmount ? null : BigInt(sell.buyAmount);
    } catch { back = null; }
    const loss = back === null ? null : Number((BigInt(c.probe) - back) * 10000n / BigInt(c.probe)) / 100;
    return {
      source: '0x quote', probe: c.probeLabel, buyable: true, sellable: back !== null,
      buy_tax_pct: pct(meta.buyTaxBps), sell_tax_pct: pct(meta.sellTaxBps), round_trip_loss_pct: loss,
    };
  } catch (err) {
    return { not_checked: `0x: ${err.response?.data?.message || err.message}` };
  }
}

const SOURCE_VERIFIED_TTL = 3 * 86400; // an address's code can't change, so neither can its verified source
const SOURCE_UNVERIFIED_TTL = 3600; // it may be verified later

/**
 * The verified ABI (and the implementation's, for a proxy), or null. Kept 3 days once verified (the code at an
 * address can't change; a proxy's implementation is read from the RPC at every scan, not kept), an hour when not.
 */
async function verifiedSource(chain, address) {
  const key = `explorer:source:${chain}:${String(address).toLowerCase()}`;
  const hit = await cache.get(key);
  if (hit && typeof hit === 'object' && 'row' in hit) return hit.row;
  const data = await explorerGet(chain, { module: 'contract', action: 'getsourcecode', address });
  const raw = Array.isArray(data?.result) ? data.result[0] : null;
  if (!raw) return null; // no record at all: read as unverified, as before, and not kept
  const row = !raw.SourceCode || !raw.ABI || /not verified/i.test(raw.ABI) ? null
    : { SourceCode: '(kept)', ABI: raw.ABI, ContractName: raw.ContractName || '', Proxy: raw.Proxy, Implementation: raw.Implementation || '' };
  await cache.set(key, { row }, row ? SOURCE_VERIFIED_TTL : SOURCE_UNVERIFIED_TTL);
  return row;
}

function powersFromAbi(abi) {
  const out = Object.fromEntries(Object.keys(POWERS).map(k => [k, []]));
  for (const f of abi) {
    if (f.type !== 'function' || f.stateMutability === 'view' || f.stateMutability === 'pure') continue;
    for (const [k, re] of Object.entries(POWERS)) if (re.test(f.name)) out[k].push(f.name);
  }
  for (const k of Object.keys(out)) out[k] = [...new Set(out[k])];
  return out;
}

// ownershipP: the RPC's read of the owner and the ERC-1967 slot; a proxy's implementation is the slot's now, the
// explorer's record only where the slot is empty (another kind of proxy).
async function evmSource(chain, token, ownershipP = null) {
  try {
    const row = await verifiedSource(chain, token);
    if (!row) return { verified: false };
    const abi = JSON.parse(row.ABI);
    let implementation = null;
    let implAbi = [];
    let implementationVerified = null;
    const slotImpl = ownershipP ? (await ownershipP.catch(() => null))?.implementation : null;
    const implAddr = isAddr(slotImpl) ? slotImpl : row.Proxy === '1' && isAddr(row.Implementation) ? row.Implementation : null;
    if (implAddr) {
      implementation = implAddr.toLowerCase();
      const impl = await verifiedSource(chain, implementation).catch(() => null);
      if (impl) implAbi = JSON.parse(impl.ABI);
      implementationVerified = !!impl;
    }
    const all = [...abi, ...implAbi];
    const fn = name => all.some(f => f.type === 'function' && f.name === name);
    return {
      verified: true, contract_name: row.ContractName || null, proxy: row.Proxy === '1', implementation, implementation_verified: implementationVerified, powers: powersFromAbi(all),
      access_control: fn('hasRole'), enumerable: fn('getRoleMemberCount') && fn('getRoleMember'), two_step: fn('pendingOwner'),
      role_getters: [...new Set(all.filter(f => f.type === 'function' && !(f.inputs || []).length && (f.outputs || []).length === 1 && f.outputs[0].type === 'bytes32' && /_ROLE$|^ROLE_/.test(f.name)).map(f => f.name))],
    };
  } catch (err) {
    return { not_checked: `explorer: ${err.message}` };
  }
}

async function evmOwnerAndProxy(chain, token) {
  // A node's own answer (owner() reverting: the coin has no owner) is an answer; no answer is a check that didn't run,
  // never "no owner" or "not upgradeable" (the checks audit, CK2-2). Nor "an owner who renounced": ownership unread is
  // unknown (`renounced: null`), which the powers' severities treat as a live owner, and an owner read is kept when only
  // the proxy slot can't be (#238 review).
  let owner = null;
  try {
    const ownerRaw = await evmRpc(chain, 'eth_call', [{ to: token, data: '0x8da5cb5b' }, 'latest']).catch(err => { if (err.fromNode) return null; throw err; });
    if (ownerRaw === undefined) return { renounced: null, not_checked: 'no RPC for this chain' };
    owner = ownerRaw && ownerRaw.length >= 66 ? ('0x' + ownerRaw.slice(-40)).toLowerCase() : null;
  } catch (err) {
    return { renounced: null, not_checked: `RPC: ${err.message}` };
  }
  const ownership = { owner, renounced: owner ? DEAD.has(owner) : null, source: 'RPC' };
  try {
    const slot = await evmRpc(chain, 'eth_getStorageAt', [token, IMPLEMENTATION_SLOT, 'latest']);
    const impl = slot && !/^0x0*$/.test(slot) ? ('0x' + slot.slice(-40)).toLowerCase() : null;
    return { ...ownership, upgradeable: !!impl, implementation: impl };
  } catch (err) {
    return { ...ownership, upgradeable: null, implementation: null, not_checked: `RPC: ${err.message}` };
  }
}

const flag = v => (v === '1' ? true : v === '0' ? false : null);
const num = v => (v === undefined || v === null || v === '' ? null : Number(v));

const GOPLUS_TIMEOUT_MS = 12000;

/**
 * GoPlus's token security report, cut to what the scan uses, or { not_checked: why }. Never throws. An answer is kept
 * as long as the scan asking (`ttl`), so a scan cut short on a click leaves it for the next one; callers asking at once
 * share one call (lib/cache.js). Skipped while the breaker is open (five failures in a row; lib/breaker.js).
 */
async function goplus(chain, token, { ttl = 6 * 3600 } = {}) {
  const id = EVM_CHAINS[chain].goplus;
  if (!id) return { not_checked: 'GoPlus does not cover this chain' };
  try {
    return await cache.cached(`goplus:token:${ttl}:${chain}:${token.toLowerCase()}`, ttl, () => goplusRead(id, token));
  } catch (err) {
    return { not_checked: err.notChecked || `GoPlus: ${err.message}` };
  }
}

/** One read of GoPlus's report; throws (nothing kept) when there's none. */
async function goplusRead(id, token) {
  {
    const data = await breaker.call('goplus', () => track('goplus', async () => (await axios.get(`https://api.gopluslabs.io/api/v1/token_security/${id}`, { params: { contract_addresses: token }, timeout: GOPLUS_TIMEOUT_MS })).data));
    const r = data?.result?.[token.toLowerCase()];
    if (!r) throw Object.assign(new Error('no report'), { notChecked: `GoPlus has no report for it${data?.message ? ` (${data.message})` : ''}` });
    const supply = num(r.total_supply);
    const share = h => {
      const bal = num(h.balance);
      if (supply && bal !== null) return bal / supply;
      const p = num(h.percent);
      return p !== null && p <= 1 ? p : null;
    };
    const holders = (r.holders || []).map(h => ({ address: h.address, tag: h.tag || null, is_contract: flag(h.is_contract), is_locked: flag(h.is_locked), share: share(h) }));
    // Pools, lockers and burn addresses aren't holders who can sell.
    const people = holders.filter(h => !h.is_contract && !h.is_locked && !DEAD.has(String(h.address).toLowerCase()));
    const lpSupply = num(r.lp_total_supply);
    const lp = (r.lp_holders || []).map(h => {
      const bal = num(h.balance);
      const p = lpSupply && bal !== null ? bal / lpSupply : (num(h.percent) !== null && num(h.percent) <= 1 ? num(h.percent) : null);
      return { address: h.address, tag: h.tag || null, locked: flag(h.is_locked) || DEAD.has(String(h.address).toLowerCase()), share: p };
    });
    const lpKnown = lp.filter(h => h.share !== null);
    return {
      source: 'GoPlus',
      honeypot: flag(r.is_honeypot),
      cannot_sell_all: flag(r.cannot_sell_all),
      buy_tax_pct: num(r.buy_tax) === null ? null : Math.round(num(r.buy_tax) * 10000) / 100,
      sell_tax_pct: num(r.sell_tax) === null ? null : Math.round(num(r.sell_tax) * 10000) / 100,
      mintable: flag(r.is_mintable),
      owner_change_balance: flag(r.owner_change_balance),
      hidden_owner: flag(r.hidden_owner),
      take_back_ownership: flag(r.can_take_back_ownership),
      pausable: flag(r.transfer_pausable),
      blacklist: flag(r.is_blacklisted),
      slippage_modifiable: flag(r.slippage_modifiable),
      selfdestruct: flag(r.selfdestruct),
      proxy: flag(r.is_proxy),
      holder_count: num(r.holder_count),
      top10_people_pct: people.length ? Math.round(people.reduce((s, h) => s + (h.share || 0), 0) * 10000) / 100 : null,
      lp_locked_pct: lpKnown.length ? Math.round(lpKnown.filter(h => h.locked).reduce((s, h) => s + h.share, 0) * 10000) / 100 : null,
      top_holders: holders.slice(0, 10),
      creator_address: /^0x[0-9a-fA-F]{40}$/.test(String(r.creator_address || '')) ? r.creator_address.toLowerCase() : null,
    };
  }
}

// ── RektBull's own reads where GoPlus is missing, and the bytecode ───────────

/**
 * Owner powers by function selector, for code whose source can't be read: the common signatures of each power in
 * POWERS. A selector in the code says the function exists, not who may call it. `mint(address)` is left out: it's
 * also a pool's own function, which a token may call.
 */
const POWER_SIGNATURES = {
  mint: ['mint(address,uint256)', 'mint(uint256)', 'mintTo(address,uint256)', 'issue(uint256)', 'issue(address,uint256)', 'increaseSupply(uint256)'],
  balances: ['setBalance(address,uint256)', 'setBalances(address[],uint256[])'],
  pause: ['pause()', 'unpause()', 'setPaused(bool)', 'pauseTrading()', 'setPause(bool)'],
  blacklist: ['blacklist(address)', 'blacklistAddress(address,bool)', 'addToBlacklist(address)', 'setBlacklist(address,bool)', 'addBlacklist(address)',
    'setBlacklisted(address,bool)', 'setBots(address[],bool)', 'addBots(address[])', 'blockBots(address[])', 'setBot(address,bool)', 'blockAddress(address)'],
  fees: ['setFee(uint256)', 'setFees(uint256,uint256)', 'setTaxFee(uint256)', 'setBuyFee(uint256)', 'setSellFee(uint256)', 'setTax(uint256)',
    'setTaxes(uint256,uint256)', 'updateFees(uint256,uint256)', 'setBuyTax(uint256)', 'setSellTax(uint256)', 'updateBuyFees(uint256,uint256,uint256)', 'updateSellFees(uint256,uint256,uint256)'],
  limits: ['setMaxTxAmount(uint256)', 'setMaxWalletSize(uint256)', 'setMaxWallet(uint256)', 'setMaxTxPercent(uint256)', 'updateMaxTxnAmount(uint256)', 'updateMaxWalletAmount(uint256)'],
  trading: ['enableTrading()', 'openTrading()', 'setTradingEnabled(bool)', 'startTrading()', 'setTrading(bool)'],
};
const SELECTORS = new Map(Object.entries(POWER_SIGNATURES).flatMap(([k, sigs]) => sigs.map(sig => [ethers.id(sig).slice(2, 10), { power: k, sig }])));

/** The 4-byte values code pushes (PUSH4's operands), read as opcodes so no other push's data is taken for one. */
function pushedSelectors(code) {
  const hex = String(code || '').replace(/^0x/, '');
  const out = new Set();
  for (let i = 0; i < hex.length; i += 2) {
    const op = parseInt(hex.slice(i, i + 2), 16);
    if (op >= 0x60 && op <= 0x7f) {
      const n = op - 0x5f;
      if (n === 4 && i + 10 <= hex.length) out.add(hex.slice(i + 2, i + 10).toLowerCase());
      i += n * 2;
    }
  }
  return out;
}

/** The owner powers whose selectors are in a token's deployed code (and its ERC-1967 implementation's): RPC. */
async function evmBytecode(chain, token, ownershipP) {
  try {
    const code = await evmRpc(chain, 'eth_getCode', [token, 'latest']);
    if (code === undefined) return { not_checked: 'no RPC for this chain' };
    if (typeof code !== 'string' || code === '0x') return { not_checked: 'RPC: no code at this address' };
    const impl = (await ownershipP.catch(() => null))?.implementation;
    const implCode = isAddr(impl) ? await evmRpc(chain, 'eth_getCode', [impl, 'latest']).catch(() => null) : null;
    const found = new Set([...pushedSelectors(code), ...(typeof implCode === 'string' ? pushedSelectors(implCode) : [])]);
    const powers = Object.fromEntries(Object.keys(POWER_SIGNATURES).map(k => [k, []]));
    for (const sel of found) { const hit = SELECTORS.get(sel); if (hit) powers[hit.power].push(hit.sig); }
    return { source: 'bytecode (RPC)', powers, ...(isAddr(impl) && typeof implCode !== 'string' ? { incomplete: 'the implementation\'s code couldn\'t be read' } : {}) };
  } catch (err) {
    return { not_checked: `RPC: ${err.message}` };
  }
}

const OWN_HOLDERS_LISTED = 50;
const TOTAL_SUPPLY = '0x18160ddd';

/**
 * RektBull's own read of who holds a coin, standing in for GoPlus's: Blockscout's list of the largest holders, each
 * one's code from the RPC (a contract is a pool, a locker or a vault, not a holder who can sell; a burn address is
 * left out too), and the supply from the RPC. The ten largest of the rest, as a share of the supply.
 */
async function ownHolders(chain, token, { timeout = 10000 } = {}) {
  try {
    const [list, supplyRaw] = await Promise.all([
      require('../providers/explorer').tokenHolders(chain, token, { limit: OWN_HOLDERS_LISTED, timeout }),
      evmRpc(chain, 'eth_call', [{ to: token, data: TOTAL_SUPPLY }, 'latest']),
    ]);
    if (supplyRaw === undefined) return { not_checked: 'no RPC for this chain' };
    const supply = supplyRaw && supplyRaw !== '0x' ? BigInt(supplyRaw.slice(0, 66)) : 0n;
    if (!(supply > 0n)) return { not_checked: 'RPC: its supply couldn\'t be read' };
    if (!list.length) return { not_checked: 'Blockscout listed no holders' };
    const people = [];
    for (const h of list) {
      if (people.length >= 10) break;
      if (DEAD.has(h.address)) continue;
      const code = await evmRpc(chain, 'eth_getCode', [h.address, 'latest']);
      if (typeof code !== 'string') return { not_checked: 'RPC: a holder\'s code couldn\'t be read' };
      if (code !== '0x' && !/^0xef0100/i.test(code)) continue; // a contract (a 7702-delegated wallet is still one key)
      people.push({ address: h.address, share: Number(BigInt(h.balance) * 1_000_000n / supply) / 1_000_000 });
    }
    const top = Math.round(people.reduce((s, h) => s + h.share, 0) * 10000) / 100;
    return { source: 'RektBull\'s own read: Blockscout\'s holder list, each holder\'s code and the supply from the RPC', listed: list.length, top10_people_pct: top, top_holders: people };
  } catch (err) {
    return { not_checked: `${err.name === 'ExplorerError' || /explorer|holders on/i.test(err.message) ? 'Blockscout' : 'RPC'}: ${err.message}` };
  }
}

/** The flags from an EVM scan's checks. */
function evmFlags({ source, ownership, trading, gp, holders, bytecode = {}, ownHolders: own = {}, honeypotIs: hp = {} }) {
  const flags = [];
  const add = (severity, id, title, evidence, from) => flags.push({ id, severity, title, evidence, source: from });
  const ownerLive = ownership.renounced === false;

  if (trading.buyable === false) add('medium', 'no_liquidity', 'No liquidity was found to trade it', `0x found no route to buy it with ${trading.probe}.`, '0x quote');
  if (trading.sellable === false) add('critical', 'unsellable', 'It could not be sold back after a buy', `0x quoted a buy of ${trading.probe}, and no sell back.`, '0x quote');
  if (gp.honeypot) add('critical', 'honeypot', 'GoPlus reports a honeypot', 'is_honeypot = 1', 'GoPlus');
  if (gp.cannot_sell_all) add('high', 'cannot_sell_all', 'Holders can\'t sell their whole balance', 'cannot_sell_all = 1', 'GoPlus');
  if (gp.owner_change_balance) add('critical', 'owner_change_balance', 'The owner can change holders\' balances', 'owner_change_balance = 1', 'GoPlus');
  if (trading.round_trip_loss_pct !== null && trading.round_trip_loss_pct !== undefined) {
    const l = trading.round_trip_loss_pct;
    if (l > 50) add('critical', 'round_trip', `Selling straight back loses ${l}%`, `A buy of ${trading.probe} sold straight back.`, '0x quote');
    else if (l > 20) add('high', 'round_trip', `Selling straight back loses ${l}%`, `A buy of ${trading.probe} sold straight back: a sell tax, or a thin pool.`, '0x quote');
  }
  const sellTax = Math.max(trading.sell_tax_pct ?? 0, gp.sell_tax_pct ?? 0);
  const buyTax = Math.max(trading.buy_tax_pct ?? 0, gp.buy_tax_pct ?? 0);
  const tax = Math.max(sellTax, buyTax);
  if (tax > 10) add('high', 'tax', `It taxes trades: ${buyTax}% to buy, ${sellTax}% to sell`, 'The higher of 0x\'s and GoPlus\'s figures.', '0x quote / GoPlus');
  else if (tax > 5) add('medium', 'tax', `It taxes trades: ${buyTax}% to buy, ${sellTax}% to sell`, 'The higher of 0x\'s and GoPlus\'s figures.', '0x quote / GoPlus');

  if (source.verified === false) add('high', 'unverified', 'Its source code isn\'t verified', 'Nothing it can do can be read.', 'explorer');
  if (ownership.upgradeable || source.proxy || gp.proxy) add('high', 'upgradeable', 'Its code can be replaced (a proxy)', ownership.implementation ? `Implementation now: ${ownership.implementation}` : 'Reported as a proxy.', ownership.upgradeable ? 'RPC' : source.proxy ? 'explorer' : 'GoPlus');
  if (gp.hidden_owner) add('high', 'hidden_owner', 'It has a hidden owner', 'hidden_owner = 1', 'GoPlus');
  if (gp.take_back_ownership) add('high', 'take_back_ownership', 'Ownership can be taken back after renouncing', 'can_take_back_ownership = 1', 'GoPlus');
  if (gp.selfdestruct) add('high', 'selfdestruct', 'It can self-destruct', 'selfdestruct = 1', 'GoPlus');

  const p = source.powers || {};
  const powerSev = { mint: 'high', balances: 'critical', blacklist: 'high', fees: 'medium', pause: 'medium', limits: 'medium', trading: 'medium' };
  const powerTitle = { mint: 'New tokens can be minted', balances: 'The owner may be able to change holders\' balances', blacklist: 'Holders can be blacklisted', fees: 'Its fees or taxes can be changed', pause: 'Transfers can be paused', limits: 'Transaction or wallet limits can be changed', trading: 'Trading can be switched on or off' };
  // GoPlus's reading of the same power, where it has one.
  const goplusSays = { mint: gp.mintable, balances: gp.owner_change_balance, blacklist: gp.blacklist, pause: gp.pausable };
  // Who holds each power through a role: its own role, or the admin role that grants it.
  const roleList = holders?.roles?.list || null;
  const heldBy = k => (roleList || []).filter(r => (r.power === k || r.power === 'admin') && r.holders.length);
  for (const [k, fns] of Object.entries(p)) {
    if (!fns.length) continue;
    // Renounced ownership makes an onlyOwner power dead code, but a role or
    // a proxy can still hold it. With the roles read, that is known; without
    // them, lowered to medium when GoPlus still reports the power, to info
    // when nothing does.
    const roles = heldBy(k);
    let sev, why;
    if (ownership.renounced && roles.length) {
      sev = powerSev[k];
      why = ` Ownership is renounced, but roles hold it: ${roles.map(r => `${r.role} (${r.holders.length})`).join(', ')}.`;
    } else if (ownership.renounced && roleList) {
      sev = goplusSays[k] ? 'medium' : 'info';
      why = ' Ownership is renounced and no role holds it.';
    } else {
      sev = ownerLive || ownership.renounced === null ? powerSev[k] : goplusSays[k] ? 'medium' : 'info';
      why = ownership.renounced
        ? goplusSays[k] ? ' Ownership is renounced, but GoPlus still reports this power: a role may hold it.' : ' Ownership is renounced, so an owner-only power is dead; check whether a role holds it.'
        : holders?.owner ? ` The owner is ${holders.owner.label}.` : '';
    }
    add(sev, `power_${k}`, powerTitle[k], `Functions in the verified source: ${fns.join(', ')}.${why}`, 'verified ABI');
  }
  holderFlags(holders, add);
  if (gp.mintable && !(p.mint || []).length) add(ownerLive ? 'high' : 'medium', 'mintable', 'GoPlus reports it mintable', 'is_mintable = 1', 'GoPlus');
  if (gp.blacklist && !(p.blacklist || []).length) add('high', 'blacklist', 'GoPlus reports a blacklist', 'is_blacklisted = 1', 'GoPlus');
  if (gp.pausable && !(p.pause || []).length) add('medium', 'pausable', 'GoPlus reports transfers pausable', 'transfer_pausable = 1', 'GoPlus');
  if (gp.slippage_modifiable) add('high', 'slippage_modifiable', 'The owner can change the tax at will', 'slippage_modifiable = 1', 'GoPlus');

  if (gp.top10_people_pct !== null && gp.top10_people_pct !== undefined) {
    if (gp.top10_people_pct > 50) add('high', 'concentration', `The top holders (excluding pools, lockers and burns) hold ${gp.top10_people_pct}%`, 'Of the ten largest holders GoPlus lists.', 'GoPlus');
    else if (gp.top10_people_pct > 30) add('medium', 'concentration', `The top holders (excluding pools, lockers and burns) hold ${gp.top10_people_pct}%`, 'Of the ten largest holders GoPlus lists.', 'GoPlus');
  }
  if (gp.lp_locked_pct !== null && gp.lp_locked_pct !== undefined && gp.lp_locked_pct < 50) {
    add(gp.lp_locked_pct < 10 ? 'high' : 'medium', 'lp_unlocked', `Only ${gp.lp_locked_pct}% of its liquidity is locked or burned`, 'Of the liquidity-pool tokens GoPlus lists.', 'GoPlus');
  }
  // The bytecode's powers, where the source can't be read: unverified, or a verified proxy whose implementation's
  // source can't be (where it can, the ABI's names say the same, above).
  if (source.verified !== true || (source.implementation && source.implementation_verified === false)) {
    const bp = bytecode.powers || {};
    const bSev = powerSev;
    const bTitle = powerTitle;
    const lower = { critical: 'high', high: 'medium', medium: 'info' };
    for (const [k, sigs] of Object.entries(bp)) {
      if (!sigs.length) continue;
      // Renounced ownership ends an owner-only power, but unread code may give it to someone else: one step lower.
      const sev = ownership.renounced ? lower[bSev[k]] : bSev[k];
      add(sev, `bytecode_${k}`, `${bTitle[k]} (seen in its code)`, `Selectors in its deployed code: ${sigs.join(', ')}. The source can't be read, so who may call them is unknown.${ownership.renounced ? ' Ownership is renounced.' : ''}`, 'bytecode (RPC)');
    }
  }
  // RektBull's own holders read, where GoPlus didn't answer.
  if (own.top10_people_pct !== null && own.top10_people_pct !== undefined) {
    if (own.top10_people_pct > 50) add('high', 'concentration', `The top holders (excluding contracts and burns) hold ${own.top10_people_pct}%`, `Of the ${own.listed} largest holders Blockscout lists.`, 'Blockscout / RPC');
    else if (own.top10_people_pct > 30) add('medium', 'concentration', `The top holders (excluding contracts and burns) hold ${own.top10_people_pct}%`, `Of the ${own.listed} largest holders Blockscout lists.`, 'Blockscout / RPC');
  }
  // Honeypot.is, where GoPlus didn't answer and it's on.
  if (hp.honeypot === true) add('critical', 'honeypot', 'Honeypot.is reports a honeypot', hp.honeypot_reason || 'Its simulated sale failed.', 'Honeypot.is');
  const hpTax = Math.max(hp.buy_tax_pct ?? 0, hp.sell_tax_pct ?? 0);
  if (!gp.source && hpTax > Math.max(trading.buy_tax_pct ?? 0, trading.sell_tax_pct ?? 0)) {
    if (hpTax > 10) add('high', 'tax', `It taxes trades: ${hp.buy_tax_pct ?? 0}% to buy, ${hp.sell_tax_pct ?? 0}% to sell`, 'Honeypot.is\'s simulated trade (higher than 0x\'s).', 'Honeypot.is');
    else if (hpTax > 5) add('medium', 'tax', `It taxes trades: ${hp.buy_tax_pct ?? 0}% to buy, ${hp.sell_tax_pct ?? 0}% to sell`, 'Honeypot.is\'s simulated trade (higher than 0x\'s).', 'Honeypot.is');
  }
  if (ownership.renounced) add('info', 'renounced', 'Ownership is renounced', `owner() is ${ownership.owner}.`, 'RPC');
  // One flag an id: where two sources raise the same one (a tax), the more severe is kept.
  const byId = new Map();
  for (const f of flags) if (!byId.has(f.id) || RANK[f.severity] > RANK[byId.get(f.id).severity]) byId.set(f.id, f);
  return [...byId.values()];
}

/** Where our checks and GoPlus (or Honeypot.is, standing in for it) disagree, both are said. */
function disagreements(trading, gp, hp = {}) {
  const out = [];
  if (trading.sellable === true && hp.honeypot === true) out.push('0x could sell it straight back, but Honeypot.is calls it a honeypot: it may block sells only for some holders or after a delay.');
  if (trading.sellable === false && hp.honeypot === false) out.push('Honeypot.is doesn\'t call it a honeypot, but 0x found no way to sell it back: the pool may be too thin.');
  if (trading.sellable === true && gp.honeypot === true) out.push('0x could sell it straight back, but GoPlus calls it a honeypot: it may block sells only for some holders or after a delay.');
  if (trading.sellable === false && gp.honeypot === false) out.push('GoPlus doesn\'t call it a honeypot, but 0x found no way to sell it back: the pool may be too thin.');
  for (const side of ['buy', 'sell']) {
    const a = trading[`${side}_tax_pct`], b = gp[`${side}_tax_pct`];
    if (a !== null && a !== undefined && b !== null && b !== undefined && Math.abs(a - b) > 2) out.push(`The ${side} tax differs: ${a}% by 0x, ${b}% by GoPlus.`);
  }
  return out;
}

// ── Who holds the powers ────────────────────────────────────────────

const ROLE_GRANTED = ethers.id('RoleGranted(bytes32,address,address)');
const ROLE_REVOKED = ethers.id('RoleRevoked(bytes32,address,address)');
const ACCESS = new ethers.Interface([
  'function hasRole(bytes32,address) view returns (bool)',
  'function getRoleMemberCount(bytes32) view returns (uint256)',
  'function getRoleMember(bytes32,uint256) view returns (address)',
  'function pendingOwner() view returns (address)',
  'function getThreshold() view returns (uint256)',
  'function getOwners() view returns (address[])',
  'function getMinDelay() view returns (uint256)',
]);
const MAX_ROLE_LOG_PAGES = 3;
const MAX_HOLDERS = 25;
/** Roles by hash: OpenZeppelin's admin role, and common names; a contract's own *_ROLE() getters add to these. */
const KNOWN_ROLES = {
  [ethers.ZeroHash]: 'DEFAULT_ADMIN_ROLE',
  ...Object.fromEntries(['MINTER_ROLE', 'PAUSER_ROLE', 'BURNER_ROLE', 'UPGRADER_ROLE', 'BLACKLISTER_ROLE', 'BLOCKLISTER_ROLE', 'FREEZER_ROLE', 'ADMIN_ROLE', 'MANAGER_ROLE', 'OPERATOR_ROLE', 'GOVERNOR_ROLE', 'RESCUER_ROLE', 'FEE_MANAGER_ROLE'].map(n => [ethers.id(n), n])),
};
/** What a role's name says it can do. */
function rolePower(name) {
  if (/DEFAULT_ADMIN|^ADMIN|OWNER|GOVERNOR/i.test(name)) return 'admin';
  if (/MINT/i.test(name)) return 'mint';
  if (/BLACK|BLOCK|DENY|FREEZ|BAN/i.test(name)) return 'blacklist';
  if (/PAUS/i.test(name)) return 'pause';
  if (/UPGRAD/i.test(name)) return 'upgrade';
  if (/FEE|TAX/i.test(name)) return 'fees';
  return null;
}

async function viewCall(chain, to, fn, args = []) {
  try {
    const r = await evmRpc(chain, 'eth_call', [{ to, data: ACCESS.encodeFunctionData(fn, args) }, 'latest']);
    return r && r !== '0x' ? ACCESS.decodeFunctionResult(fn, r) : null;
  } catch { return null; }
}

/** What an address is: one key, a Safe and its threshold, a timelock and its delay, or another contract. */
async function whoIs(chain, address) {
  const code = await evmRpc(chain, 'eth_getCode', [address, 'latest']);
  if (typeof code !== 'string') return { is: 'unknown', one_key: false, label: 'not read (no code returned)' };
  if (code === '0x') return { is: 'wallet', one_key: true, label: 'a plain wallet (one key)' };
  if (/^0xef0100/i.test(code)) return { is: 'wallet', one_key: true, label: 'a wallet with delegated code (EIP-7702): one key' };
  const t = await viewCall(chain, address, 'getThreshold');
  const o = t && await viewCall(chain, address, 'getOwners');
  if (t && o) return { is: 'safe', threshold: Number(t[0]), signers: o[0].length, one_key: Number(t[0]) <= 1, label: `a Safe, ${t[0]} of ${o[0].length}` };
  const d = await viewCall(chain, address, 'getMinDelay');
  if (d) return { is: 'timelock', delay_seconds: Number(d[0]), one_key: false, label: `a timelock with a ${Number(d[0])}-second delay` };
  return { is: 'contract', one_key: false, label: 'a contract whose rules aren\'t read here' };
}

/** Accounts holding each role now: from the logs, each confirmed with hasRole. */
async function rolesFromLogs(chain, token) {
  const events = [];
  let incomplete = false;
  for (const topic0 of [ROLE_GRANTED, ROLE_REVOKED]) {
    for (let page = 1; page <= MAX_ROLE_LOG_PAGES; page++) {
      const data = await explorerGet(chain, { module: 'logs', action: 'getLogs', address: token, topic0, fromBlock: 0, toBlock: 'latest', page, offset: 1000 });
      const rows = Array.isArray(data?.result) ? data.result : [];
      if (data?.status !== '1' && rows.length === 0) {
        if (/no records/i.test(String(data?.message || ''))) break;
        throw new Error(`the explorer said: ${typeof data?.result === 'string' ? data.result : data?.message || 'no logs'}`);
      }
      for (const l of rows) events.push({ granted: topic0 === ROLE_GRANTED, role: String(l.topics?.[1] || '').toLowerCase(), account: ('0x' + String(l.topics?.[2] || '').slice(-40)).toLowerCase(), block: Number(l.blockNumber) || 0, index: Number(l.logIndex) || 0 }); // the explorer writes a zero index as "0x"
      if (rows.length < 1000) break;
      if (page === MAX_ROLE_LOG_PAGES) incomplete = true;
    }
  }
  // The latest event per role and account decides; hasRole has the last word.
  events.sort((a, b) => a.block - b.block || a.index - b.index);
  const state = new Map();
  for (const e of events) state.set(`${e.role}|${e.account}`, e.granted);
  const out = new Map();
  for (const [k, granted] of state) {
    if (!granted) continue;
    const [role, account] = k.split('|');
    const live = await viewCall(chain, token, 'hasRole', [role, account]);
    if (live && live[0] === true) (out.get(role) || out.set(role, []).get(role)).push(account);
  }
  return { holders: out, incomplete, source: 'the explorer\'s RoleGranted and RoleRevoked logs, each confirmed with hasRole (RPC)' };
}

/** Accounts holding each named role, from a contract that lists them. */
async function rolesFromEnumeration(chain, token, names) {
  const out = new Map();
  for (const role of Object.keys(names)) {
    const n = await viewCall(chain, token, 'getRoleMemberCount', [role]);
    const count = n ? Math.min(Number(n[0]), MAX_HOLDERS) : 0;
    for (let i = 0; i < count; i++) {
      const m = await viewCall(chain, token, 'getRoleMember', [role, i]);
      if (m) (out.get(role) || out.set(role, []).get(role)).push(String(m[0]).toLowerCase());
    }
  }
  return { holders: out, incomplete: false, source: 'RPC: the contract\'s own list of role members (named roles only)' };
}

/** Who holds the owner's and the roles' powers. */
async function evmHolders(chain, token, source, ownership) {
  if (ownership.not_checked) return { not_checked: ownership.not_checked };
  const cache = new Map();
  const who = async a => { if (!cache.has(a)) cache.set(a, await whoIs(chain, a).catch(err => ({ is: 'unknown', one_key: false, label: `not read (${err.message})` }))); return cache.get(a); };
  const out = { source: 'RPC' };
  if (ownership.owner && !ownership.renounced) out.owner = { address: ownership.owner, ...(await who(ownership.owner)) };
  if (source.two_step) {
    const p = await viewCall(chain, token, 'pendingOwner');
    const pending = p ? String(p[0]).toLowerCase() : null;
    if (pending && !DEAD.has(pending)) out.pending_owner = { address: pending, ...(await who(pending)) };
  }
  if (!source.access_control) return out;
  const names = { ...KNOWN_ROLES };
  for (const fn of source.role_getters || []) {
    try {
      const r = await evmRpc(chain, 'eth_call', [{ to: token, data: ethers.id(`${fn}()`).slice(0, 10) }, 'latest']);
      if (r && r.length >= 66) names[r.slice(0, 66).toLowerCase()] = fn;
    } catch { /* a getter that fails names nothing */ }
  }
  let read;
  try {
    read = await rolesFromLogs(chain, token);
  } catch (err) {
    if (!source.enumerable) { out.roles = { not_checked: `Role holders: ${err.message}` }; return out; }
    read = await rolesFromEnumeration(chain, token, names);
    read.note = `The logs couldn't be read (${err.message}); roles were read from the contract's own list.`;
  }
  const roles = [];
  for (const [hash, accounts] of read.holders) {
    const name = names[hash] || `unnamed role ${hash.slice(0, 10)}…`;
    const holders = [];
    for (const a of accounts.slice(0, MAX_HOLDERS)) holders.push({ address: a, ...(await who(a)) });
    roles.push({ role: name, hash, power: rolePower(name), holders, ...(accounts.length > MAX_HOLDERS ? { more: accounts.length - MAX_HOLDERS } : {}) });
  }
  out.roles = { source: read.source, list: roles, ...(read.incomplete ? { incomplete: `More than ${MAX_ROLE_LOG_PAGES * 1000} role logs of one kind: the oldest are read.` } : {}), ...(read.note ? { note: read.note } : {}) };
  return out;
}

/** The flags that say who holds the powers. */
function holderFlags(holders, add) {
  if (!holders || holders.not_checked) return;
  if (holders.owner) add(holders.owner.one_key ? 'medium' : 'info', 'owner_is', `The owner is ${holders.owner.label}`, `owner() is ${holders.owner.address}.`, 'RPC');
  if (holders.pending_owner) add('medium', 'pending_owner', `Ownership is being handed to ${holders.pending_owner.label}`, `pendingOwner() is ${holders.pending_owner.address}: it takes over when it accepts.`, 'RPC');
  const sev = { admin: 'high', mint: 'high', blacklist: 'high', upgrade: 'high', pause: 'medium', fees: 'medium' };
  const does = { admin: 'can grant and revoke every role', mint: 'can mint', blacklist: 'can blacklist or freeze holders', upgrade: 'can replace the code', pause: 'can pause transfers', fees: 'can change fees' };
  // One flag a holder, its id naming the holder: a buy confirms risks by id, so confirming one holder of a power
  // never covers another found since (#267 review).
  for (const r of holders.roles?.list || []) {
    for (const h of r.holders) {
      const what = r.power ? `: it ${does[r.power]}` : '';
      if (h.one_key) add(r.power ? sev[r.power] : 'info', `role_${r.power || 'other'}:${String(h.address).toLowerCase()}`, `One key holds ${r.role}${what}`, `${h.address} is ${h.label}.`, 'explorer logs / RPC');
      else if (h.is === 'contract' || h.is === 'unknown') add(r.power ? 'medium' : 'info', `role_${r.power || 'other'}:${String(h.address).toLowerCase()}`, `${r.role} is held by a contract whose rules aren't read${what}`, `${h.address}.`, 'explorer logs / RPC');
      else add('info', `role_${r.power || 'other'}:${String(h.address).toLowerCase()}`, `${r.role} is held by ${h.label}`, `${h.address}.`, 'explorer logs / RPC');
    }
  }
}

const timeoutAfter = (ms, value) => new Promise(r => { const t = setTimeout(() => r(value), ms); t.unref?.(); });

/**
 * fast (a Trade desk click): GoPlus is waited for only TOKEN_CHECK_GOPLUS_MARGIN_MS once RektBull's own checks are done;
 * its read goes on and is kept for the next check. The stand-ins, when GoPlus didn't answer, get the same margin.
 * ttl: how long GoPlus's and Honeypot.is's answers are kept (the scan's own).
 */
async function scanEvm(chain, token, { fast = false, ttl } = {}) {
  const ownershipP = evmOwnerAndProxy(chain, token);
  const gpP = goplus(chain, token, { ttl });
  // GoPlus's answer as soon as it comes (goplus() never rejects), so one that lands while the rest finishes counts.
  let gpLanded = null;
  gpP.then(v => { gpLanded = v; }, () => {});
  // RektBull's own checks, the holders of the powers included: on a click, GoPlus's margin starts once they're done.
  const ownP = Promise.all([evmSource(chain, token, ownershipP), ownershipP, evmTrading(chain, token), evmBytecode(chain, token, ownershipP)])
    .then(async ([source, ownership, trading, bytecode]) => {
      const holders = source.verified ? await evmHolders(chain, token, source, ownership).catch(err => ({ not_checked: `Holders of the powers: ${err.message}` })) : null;
      return [source, ownership, trading, bytecode, holders];
    });
  const margin = env.tokenCheckGoplusMarginMs;
  const SLOW = { not_checked: `GoPlus didn't answer within ${margin / 1000} seconds of RektBull's own checks (still being read for the next check)`, slow: true };
  let [[source, ownership, trading, bytecode, holders], gp] = fast
    ? await ownP.then(async own => [own, await Promise.race([gpP, timeoutAfter(margin, SLOW)])])
    : await Promise.all([ownP, gpP]);
  // GoPlus didn't answer (not slow on a click: failed, refused, or not covering the chain): RektBull's own holders read
  // and Honeypot.is stand in.
  let own = null, hp = null;
  if (gp.not_checked && !gp.slow && EVM_CHAINS[chain].goplus) {
    const wait = fast ? margin + 1000 : 15000;
    const NOT_IN_TIME = { not_checked: `no answer within ${wait / 1000} seconds` };
    [own, hp] = await Promise.all([
      Promise.race([ownHolders(chain, token, { timeout: Math.min(wait, 10000) }), timeoutAfter(wait, NOT_IN_TIME)]),
      Promise.race([require('../providers/honeypotis').check(chain, token, { ttl, timeout: Math.min(wait, 10000) }), timeoutAfter(wait, NOT_IN_TIME)]),
    ]);
  }
  // A slow GoPlus that answered while the stand-ins ran is used after all.
  if (gp.slow && gpLanded && !gpLanded.not_checked) gp = gpLanded;
  const flags = evmFlags({ source, ownership, trading, gp, holders, bytecode, ownHolders: own || {}, honeypotIs: hp || {} });
  const { slow, ...gpOut } = gp;
  return {
    checks: { source, ownership, trading, goplus: gpOut, bytecode, ...(own ? { own_holders: own } : {}), ...(hp && !/is off/.test(hp.not_checked || '') ? { honeypot_is: hp } : {}), ...(holders ? { holders } : {}) },
    flags, disagreements: disagreements(trading, gp, hp || {}),
    incomplete: !!(trading.not_checked && gp.not_checked && !(hp && hp.simulated)),
    goplus_slow: !!slow,
  };
}

// ── Solana ─────────────────────────────────────────────────────────────────

const solanaRpc = (method, params) => rpc.solanaRpc(method, params);

// Jupiter's Swap API v2 quote (providers/jupiter.js): a price only, nothing to sign. Its Meta-Aggregator
// includes Jupiter's own fee (up to 0.5% a side for a token under a day old), so the round trip below is
// a touch worse than a trade through RektBull, which uses Jupiter's fee-free Router.
const jupiterOut = (inputMint, outputMint, amount) => require('../providers/jupiter').quote({ inputMint, outputMint, amount });

async function scanSolana(mint) {
  const flags = [];
  const add = (severity, id, title, evidence, source) => flags.push({ id, severity, title, evidence, source });
  const checks = {};

  try {
    const acct = await solanaRpc('getAccountInfo', [mint, { encoding: 'jsonParsed' }]);
    const v = acct?.value;
    const info = v?.data?.parsed?.info;
    if (!info) {
      checks.mint = { not_checked: 'not a token mint' };
    } else {
      const exts = Array.isArray(info.extensions) ? info.extensions : [];
      const ext = name => exts.find(e => e.extension === name)?.state || null;
      const fee = ext('transferFeeConfig');
      const feeBps = fee ? Number(fee.newerTransferFee?.transferFeeBasisPoints ?? fee.olderTransferFee?.transferFeeBasisPoints ?? 0) : 0;
      const delegate = ext('permanentDelegate')?.delegate || null;
      const hook = ext('transferHook')?.programId || null;
      const frozenByDefault = ext('defaultAccountState')?.accountState === 'frozen';
      checks.mint = {
        source: 'Solana RPC', program: v.owner === TOKEN_2022 ? 'Token-2022' : 'SPL Token',
        supply: String(info.supply ?? ''), decimals: info.decimals,
        mint_authority: info.mintAuthority || null, freeze_authority: info.freezeAuthority || null,
        extensions: exts.map(e => e.extension), transfer_fee_pct: pct(feeBps), permanent_delegate: delegate, transfer_hook: hook, frozen_by_default: frozenByDefault,
      };
      if (info.freezeAuthority) add('critical', 'freeze_authority', 'Its issuer can freeze any holder\'s tokens', `Freeze authority: ${info.freezeAuthority}.`, 'Solana RPC');
      if (delegate) add('critical', 'permanent_delegate', 'Someone can move or burn any holder\'s tokens', `Permanent delegate: ${delegate}.`, 'Solana RPC');
      if (frozenByDefault) add('critical', 'frozen_by_default', 'New token accounts start frozen', 'defaultAccountState = frozen.', 'Solana RPC');
      if (info.mintAuthority) add('high', 'mint_authority', 'New tokens can still be minted', `Mint authority: ${info.mintAuthority}.`, 'Solana RPC');
      if (hook) add('high', 'transfer_hook', 'Every transfer runs another program, which can block it', `Transfer hook program: ${hook}.`, 'Solana RPC');
      if (feeBps > 1000) add('high', 'transfer_fee', `It takes ${pct(feeBps)}% of every transfer`, 'Token-2022 transfer fee.', 'Solana RPC');
      else if (feeBps > 500) add('medium', 'transfer_fee', `It takes ${pct(feeBps)}% of every transfer`, 'Token-2022 transfer fee.', 'Solana RPC');

      try {
        const largest = await solanaRpc('getTokenLargestAccounts', [mint]);
        const top = (largest?.value || []).slice(0, 10);
        const supply = Number(info.supply) || 0;
        const owners = top.length ? await solanaRpc('getMultipleAccounts', [top.map(t => t.address), { encoding: 'jsonParsed' }]) : { value: [] };
        const rows = top.map((t, i) => ({ account: t.address, owner: owners?.value?.[i]?.data?.parsed?.info?.owner || null, share: supply ? Number(t.amount) / supply : null }));
        const top10 = supply ? Math.round(rows.reduce((s, r) => s + (r.share || 0), 0) * 10000) / 100 : null;
        checks.holders = { source: 'Solana RPC', top10_pct: top10, top_holders: rows, note: 'Pools and lockers aren\'t told apart here: the largest holder is often the liquidity pool.' };
        if (top10 !== null && top10 > 80) add('high', 'concentration', `The ten largest accounts hold ${top10}%`, 'Including any pools.', 'Solana RPC');
        else if (top10 !== null && top10 > 50) add('medium', 'concentration', `The ten largest accounts hold ${top10}%`, 'Including any pools.', 'Solana RPC');
      } catch (err) {
        checks.holders = { not_checked: `Solana RPC: ${err.message}` };
      }
    }
  } catch (err) {
    checks.mint = { not_checked: err.message };
  }

  try {
    const got = await jupiterOut(WSOL, mint, SOL_PROBE_LAMPORTS);
    if (!got) {
      checks.trading = { source: 'Jupiter quote', buyable: false, note: 'Jupiter found no route to buy it' };
      add('medium', 'no_liquidity', 'No liquidity was found to trade it', 'Jupiter found no route to buy it with 0.1 SOL.', 'Jupiter quote');
    } else {
      const back = await jupiterOut(mint, WSOL, got).catch(() => null);
      const loss = back === null ? null : Number((SOL_PROBE_LAMPORTS - back) * 10000n / SOL_PROBE_LAMPORTS) / 100;
      checks.trading = { source: 'Jupiter quote', probe: '0.1 SOL', buyable: true, sellable: back !== null, round_trip_loss_pct: loss };
      if (back === null) add('critical', 'unsellable', 'It could not be sold back after a buy', 'Jupiter quoted a buy of 0.1 SOL, and no sell back.', 'Jupiter quote');
      else if (loss > 50) add('critical', 'round_trip', `Selling straight back loses ${loss}%`, 'A buy of 0.1 SOL sold straight back.', 'Jupiter quote');
      else if (loss > 20) add('high', 'round_trip', `Selling straight back loses ${loss}%`, 'A buy of 0.1 SOL sold straight back: a transfer fee, or a thin pool.', 'Jupiter quote');
    }
  } catch (err) {
    checks.trading = { not_checked: err.isJupiter ? err.message : `Jupiter: ${err.message}` };
  }
  return { checks, flags, disagreements: [], incomplete: !!(checks.mint?.not_checked || checks.trading?.not_checked) };
}

const RANK = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

/** The full scan of one token. Never throws for a check that fails; it says so. */
async function scanToken({ chain, token_address, fast = false, ttl }) {
  chain = String(chain || '').toLowerCase();
  if (!SCAN_CHAINS.includes(chain)) return { error: `chain must be one of: ${SCAN_CHAINS.join(', ')}.` };
  const token = String(token_address || '').trim();
  if (chain === 'solana' ? !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(token) : !isAddr(token)) {
    return { error: chain === 'solana' ? 'token_address must be a Solana mint address.' : 'token_address must be a contract address (0x and 40 hex characters).' };
  }
  const out = chain === 'solana' ? await scanSolana(token) : await scanEvm(chain, token.toLowerCase(), { fast, ttl });
  out.flags.sort((a, b) => RANK[b.severity] - RANK[a.severity]);
  const worst = out.flags.find(f => f.severity !== 'info');
  const verdict = worst ? worst.severity : (out.incomplete ? 'incomplete' : 'low');
  return {
    chain, token, checked_at: new Date().toISOString(),
    verdict,
    ...(out.incomplete ? { incomplete: 'The checks that decide whether it can be sold didn\'t run; don\'t rate it low on what is here.' } : {}),
    flags: out.flags,
    disagreements: out.disagreements,
    checks: out.checks,
    ...(out.goplus_slow ? { goplus_slow: true } : {}),
    note: 'Each flag names its source. A clean scan is not proof of safety: it checks known patterns, not intent.',
  };
}

module.exports = { scanToken, goplus, ownHolders, evmBytecode, pushedSelectors, POWER_SIGNATURES, SELECTORS, verifiedSource, DEAD, SCAN_CHAINS, EVM_CHAINS, POWERS, powersFromAbi, evmFlags, disagreements, rolePower, KNOWN_ROLES, ROLE_GRANTED, ROLE_REVOKED };
