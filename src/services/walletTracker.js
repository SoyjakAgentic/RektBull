/**
 * The wallet tracker (Trade desk, stage 3): follow any wallets, and get an
 * alert within seconds when one buys or sells a token, with RektBull's token
 * check (and, for a token under a week old, the bundle check) already run and
 * the buy ready on the Trade desk for your own wallet to sign.
 *
 * How a trade is seen, on every EVM chain the Trade desk trades on (Base,
 * Ethereum, Arbitrum and BNB Chain always; Robinhood Chain, Polygon, HyperEVM,
 * Avalanche, Monad, Arc, Optimism and Unichain once their RPC_URLS_<CHAIN> is
 * set): where the chain's WebSocket URL is set, the chain pushes each followed
 * wallet's Transfer events as they happen (services/walletStream.js), and the
 * tracker reads the chain itself once a minute as a backstop; elsewhere, every
 * few seconds. A read is two eth_getLogs per chain asking for the ERC-20
 * Transfer events from and to any followed wallet in the blocks since the last
 * read (wallets in groups of 100, everyone's in the same calls). Those queries
 * name no contract, so they go to your own RPC_URLS_<CHAIN> first, then keyless
 * endpoints that answer them (providers/chains.js TOPIC_LOGS_RPC). Per
 * transaction and wallet:
 *
 *   - it received a token and gave something in the same transaction: a swap,
 *     so a buy of what came in (and a sale of what went out);
 *   - it only received a token: a buy only if the wallet sent the transaction
 *     itself and paid ETH or BNB with it (an airdrop or a transfer from someone
 *     else is not a trade);
 *   - it only sent a token: a sale only if the wallet sent the transaction and
 *     ETH or BNB came back, which its receipt shows (the router unwrapping WETH
 *     or WBNB, with the amount, or four.meme's curve paying out); otherwise it
 *     was a transfer, a deposit or a repayment;
 *   - ETH, WETH, BNB, WBNB, stablecoins and VIRTUAL (and on the other chains,
 *     the Trade desk's own bases: the wrapped native coin and the dollars) are
 *     what trades are paid in, not what is traded; a token minted to the wallet or burnt from it
 *     (pool or vault shares, a loan's debt token, an LP token) means it isn't
 *     a trade.
 *
 * Limits of reading logs: a trade paid in ETH from a smart-contract wallet
 * (sent by a bundler) isn't seen, nor a sale into a pool that pays native ETH
 * without WETH (some Uniswap v4 pools); what a four.meme curve sale received
 * isn't in its logs (its value is worked out from the token's price, when
 * there is one).
 * If the tracker falls more than about two minutes behind, it starts again from
 * the newest block: a late alert isn't a signal any more.
 *
 * Solana addresses are recognised and stored the same way (migration 025),
 * but followed only once RektBull trades on Solana.
 *
 * Copying a buy (docs/WALLET_TRACKER.md, "Copying a buy"): a followed wallet
 * can carry copy settings, a preset amount and the exits. Its buy alerts then
 * carry a copy of the buy prefilled on the Trade desk, for the user's own
 * wallet to sign: RektBull never buys from an alert. The copy's stop-loss can
 * also sell when this wallet sells the coin (copySold, below): at the market,
 * never below the stop's own floor, which is the order the user signed.
 */
const { ethers } = require('ethers');
const db = require('../config/db');
const logger = require('../config/logger');
const env = require('../config/env');
const rpc = require('../providers/rpc');
const prices = require('../providers/prices');
const { cached } = require('../lib/cache');
const { TRADE_CHAINS } = require('../trade/chains');
const { topicLogsRpcUrls } = require('../providers/chains');

const lower = a => String(a || '').toLowerCase();
const agentStates = require('../admin/agentStates');

class TrackerRefused extends Error {
  constructor(message, status = 400, extra = {}) { super(message); this.status = status; Object.assign(this, extra); }
}

const WALLET_LIMIT = 25; // wallets one account follows, for everyone (free)
// Every EVM chain the Trade desk trades on. One is read once it has endpoints that answer Transfer logs by topic alone:
// keyless ones on the first four (TOPIC_LOGS_RPC), your own RPC_URLS_<CHAIN> on the rest (tracked(), below).
const CHAINS = Object.keys(TRADE_CHAINS);
// Further behind than two minutes, the read starts again from the newest block: a late alert isn't a signal.
const MAX_BEHIND_S = 120;
const LOOKUP = { ms: 10000 }; // the block-time lookups for one batch's automatic copies, all told (a setting for the tests)
const WALLETS_PER_CALL = 100;
const CHECK_MS = 8000; // the token and bundle checks an alert carries; past this it says they run on the Trade desk
const ALERTS_PER_TICK = 20; // a wallet trading in bursts: the rest are recorded and shown, not alerted
const KEEP_DAYS = 35;
const TRANSFER = ethers.id('Transfer(address,address,uint256)');
const ERC20 = new ethers.Interface(['function symbol() view returns (string)', 'function decimals() view returns (uint8)']);

/** What trades are paid in on each chain: never reported as the thing traded. */
const QUOTE = {
  base: { '0x4200000000000000000000000000000000000006': 'WETH', '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': 'USDC', '0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca': 'USDbC', '0xfde4c96c8593536e31f229ea8f37b2ada2699bb2': 'USDT', '0x50c5725949a6f0c72e6c4a641f24049a917db0cb': 'DAI', '0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b': 'VIRTUAL' },
  ethereum: { '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2': 'WETH', '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': 'USDC', '0xdac17f958d2ee523a2206206994597c13d831ec7': 'USDT', '0x6b175474e89094c44da98b954eedeac495271d0f': 'DAI' },
  arbitrum: { '0x82af49447d8a07e3bd95bd0d56f35241523fbab1': 'WETH', '0xaf88d065e77c8cc2239327c5edb3a432268e5831': 'USDC', '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8': 'USDC.e', '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9': 'USDT', '0xda10009cbd5d07dd0cecc66161fc93d7c9000da1': 'DAI' },
  bsc: { '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c': 'WBNB', '0x55d398326f99059ff775485246999027b3197955': 'USDT', '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d': 'USDC', '0xe9e7cea3dedca5984780bafc599bd69add087d56': 'BUSD' },
};
const NATIVE = { base: { symbol: 'ETH', wrapped: '0x4200000000000000000000000000000000000006' }, ethereum: { symbol: 'ETH', wrapped: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2' }, arbitrum: { symbol: 'ETH', wrapped: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1' }, bsc: { symbol: 'BNB', wrapped: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c' } };
// The other chains: from the Trade desk's own bases (trade/chains.js, each read onchain). What trades are paid in is
// every base but the native coin; the native coin is the base at the native address, wrapped as W<symbol>. Arc's native
// coin is USDC itself (18 decimals natively, 6 as its ERC-20 at 0x3600…), with no wrapped form: its price is USDC's.
const NATIVE_ADDRESS = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
for (const [chain, c] of Object.entries(TRADE_CHAINS)) {
  if (QUOTE[chain]) continue;
  const bases = Object.entries(c.bases);
  QUOTE[chain] = Object.fromEntries(bases.filter(([, b]) => lower(b.address) !== NATIVE_ADDRESS).map(([sym, b]) => [lower(b.address), sym]));
  const native = bases.find(([, b]) => lower(b.address) === NATIVE_ADDRESS);
  const wrapped = native && c.bases[`W${native[0]}`];
  NATIVE[chain] = native
    ? { symbol: native[0], wrapped: wrapped ? lower(wrapped.address) : null }
    : { symbol: 'USDC', wrapped: null, priced: lower(c.bases.USDC.address) };
}

/** The chains read now: those with endpoints that answer Transfer logs by topic alone (providers/chains.js). */
const tracked = () => CHAINS.filter(c => topicLogsRpcUrls(c).length > 0);

const short = a => (a && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const pad32 = a => '0x' + lower(a).slice(2).padStart(64, '0');
const unpad = t => '0x' + String(t).slice(-40).toLowerCase();
const within = (p, ms, what) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} seconds`)), ms).unref())]);

/* ── following ── */

/** { address, family } from what the user typed; a Solana address is recognised and stored as given. */
function parseAddress(input) {
  const s = String(input || '').trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(s)) return { address: s.toLowerCase(), family: 'evm' };
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return { address: s, family: 'solana' };
  throw new TrackerRefused('That isn\'t a wallet address (0x and 40 hex characters, or a Solana address).');
}

async function follow(accountId, { address, label } = {}) {
  const w = parseAddress(address);
  if (w.family === 'solana' && !require('../providers/yellowstone').configured()) {
    throw new TrackerRefused(`Following Solana wallets needs RektBull's Solana stream, which isn't switched on here yet. Wallets on ${chainList(tracked())} (0x…) can be followed now.`, 503);
  }
  const { rows: [{ n }] } = await db.query('SELECT count(*)::int AS n FROM followed_wallets WHERE account_id = $1 AND address <> $2', [accountId, w.address]);
  if (n >= WALLET_LIMIT) throw new TrackerRefused(`You can follow up to ${WALLET_LIMIT} wallets; stop following one first.`, 409);
  await db.query(
    `INSERT INTO followed_wallets (account_id, address, family, label) VALUES ($1, $2, $3, $4)
     ON CONFLICT (account_id, address) DO UPDATE SET label = COALESCE(EXCLUDED.label, followed_wallets.label)`,
    [accountId, w.address, w.family, label ? String(label).trim().slice(0, 40) || null : null],
  );
  return list(accountId);
}

/** The most and least a copy's preset may be: the Trade desk's own checks still run on the buy itself. */
const COPY_USD = { min: 5, max: 10000 };
const COPY_FIELDS = ['copy_usd', 'copy_stop_pct', 'copy_take_pct', 'copy_sell_with'];
const copyOf = f => (f && f.copy_usd !== null && f.copy_usd !== undefined ? {
  usd: Number(f.copy_usd), stop_pct: f.copy_stop_pct === null ? null : Number(f.copy_stop_pct),
  take_pct: f.copy_take_pct === null || f.copy_take_pct === undefined ? null : Number(f.copy_take_pct), sell_with: !!f.copy_sell_with,
} : null);

/**
 * A followed wallet's copy settings: { usd, stop_pct, take_pct?, sell_with }, or { usd: null } to stop offering
 * copies. Every copy carries a stop-loss: "sell when they sell" is that stop-loss's second trigger.
 */
async function setCopy(accountId, id, body = {}) {
  let v = [null, null, null, true];
  if (body.usd !== null && body.usd !== undefined && body.usd !== '') {
    const usd = Number(body.usd);
    if (!(usd >= COPY_USD.min && usd <= COPY_USD.max)) throw new TrackerRefused(`A copy's amount must be $${COPY_USD.min} to $${COPY_USD.max.toLocaleString('en-US')}.`);
    const stop = Number(body.stop_pct);
    if (!(stop >= 1 && stop <= 90)) throw new TrackerRefused('Every copy carries a stop-loss: stop_pct must be 1 to 90 (percent below what the buy cost).');
    let take = null;
    if (body.take_pct !== null && body.take_pct !== undefined && body.take_pct !== '') {
      take = Number(body.take_pct);
      if (!(take >= 1 && take <= 1000)) throw new TrackerRefused('take_pct must be 1 to 1,000 (percent above what the buy cost).');
    }
    v = [usd, stop, take, body.sell_with !== false];
  }
  const { rowCount } = await db.query(
    `UPDATE followed_wallets SET copy_usd = $3, copy_stop_pct = $4, copy_take_pct = $5, copy_sell_with = $6 WHERE id = $1 AND account_id = $2`,
    [Number(id) || 0, accountId, ...v]);
  if (!rowCount) throw new TrackerRefused('not found', 404);
  return list(accountId);
}

/**
 * Copying a followed wallet's buys automatically, with the account's copy budget: on Solana in the order program
 * (trade/sniper.js), on BNB Chain and Base in the Meme Budgets contract (trade/memeBudgets.js). On or off.
 */
async function setAutoCopy(accountId, id, on) {
  const { rows: [f] } = await db.query('SELECT address, family FROM followed_wallets WHERE id = $1 AND account_id = $2', [Number(id) || 0, accountId]);
  if (!f) throw new TrackerRefused('not found', 404);
  await db.query('UPDATE followed_wallets SET auto_copy = $3 WHERE id = $1 AND account_id = $2', [Number(id), accountId, !!on]);
  return list(accountId);
}

/** A wallet this account follows, as stored (for a copy's exits): its address, or null. */
async function followed(accountId, address) {
  if (!address) return null;
  const a = /^0x/i.test(address) ? lower(address) : String(address);
  const { rows: [f] } = await db.query('SELECT address FROM followed_wallets WHERE account_id = $1 AND address = $2', [accountId, a]);
  return f ? f.address : null;
}

async function unfollow(accountId, id) {
  const { rowCount } = await db.query('DELETE FROM followed_wallets WHERE id = $1 AND account_id = $2', [Number(id) || 0, accountId]);
  if (!rowCount) throw new TrackerRefused('not found', 404);
  return list(accountId);
}

/** A chain's name and transaction links: the Trade desk's EVM chains, and Solana (its own module, trade/solana.js). */
const SOLANA = { label: 'Solana', explorerTx: sig => `https://solscan.io/tx/${sig}` };
const chainOf = c => (c === 'solana' ? SOLANA : TRADE_CHAINS[c]);
const chainList = cs => { const n = cs.map(c => TRADE_CHAINS[c].label); return n.length > 1 ? `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}` : n[0] || 'no chain yet'; };

const tradeLink = (chain, token) => `/trade?chain=${chain}&token=${token}&side=buy#trade-card`;
/** A buy alert's copy: the Trade desk prefilled with the follower's settings. The user's wallet still signs it. */
function copyLink(chain, token, wallet, c) {
  const q = { chain, token, side: 'buy', amount: String(c.usd), copy: wallet, stop: String(c.stop_pct), sell_with: c.sell_with ? '1' : '0' };
  if (c.take_pct) q.take = String(c.take_pct);
  return `/trade?${new URLSearchParams(q)}#trade-card`;
}
const tokenLink = (chain, token) => `/token?chain=${chain}&token=${token}`;

function presentTrade(t, label) {
  return {
    chain: t.chain, chain_name: chainOf(t.chain)?.label || t.chain, wallet: t.wallet, label: label || null, side: t.side, token: t.token, symbol: t.symbol,
    amount: t.amount === null ? null : Number(t.amount), other: t.other, usd: t.usd === null ? null : Number(t.usd), tx: t.tx_hash,
    tx_url: chainOf(t.chain)?.explorerTx(t.tx_hash) || null, at: t.seen_at, buy: tradeLink(t.chain, t.token), page: tokenLink(t.chain, t.token),
  };
}

/** The wallets this account follows, and their latest trades since it followed them. */
async function list(accountId) {
  const wallets = await db.query(`SELECT id, address, family, label, created_at, auto_copy, ${COPY_FIELDS.join(', ')} FROM followed_wallets WHERE account_id = $1 ORDER BY created_at`, [accountId]);
  const { rows: trades } = await db.query(
    `SELECT t.*, f.label FROM wallet_trades t JOIN followed_wallets f ON f.address = t.wallet AND f.account_id = $1
     WHERE t.seen_at >= f.created_at ORDER BY t.seen_at DESC, t.id DESC LIMIT 50`, [accountId]);
  const on = await require('./myAgents').isOn(accountId, 'wallet_tracker');
  return {
    wallets: wallets.rows.map(w => ({ id: w.id, address: w.address, family: w.family, label: w.label, created_at: w.created_at, copy: copyOf(w), auto_copy: !!w.auto_copy })),
    copy_limits: { min_usd: COPY_USD.min, max_usd: COPY_USD.max }, limit: WALLET_LIMIT, alerts_on: on,
    chains: [...tracked().map(c => TRADE_CHAINS[c].label), ...(require('../providers/yellowstone').configured() ? ['Solana'] : [])],
    trades: trades.map(t => presentTrade(t, t.label)),
    source: 'Token transfers (ERC-20 Transfer events) pushed by the chain as they happen where RektBull streams it, and read from each chain every few seconds where it doesn\'t (once a minute as a backstop where it does); on Solana, each followed wallet\'s transactions as the chain confirms them (Yellowstone gRPC). A check that couldn\'t run says why',
    note: 'A wallet\'s trades are information, not advice. Wallets that did well before can lose everything on the next trade, and some wallets trade to be copied.',
  };
}

/* ── reading the chains ── */

/** A token's symbol and decimals, read from its contract (a day). */
async function tokenMeta(chain, token) {
  if (QUOTE[chain]?.[token] && /^(USDC|USDbC|USDC\.e|USDT)$/.test(QUOTE[chain][token]) && chain !== 'bsc') return { symbol: QUOTE[chain][token], decimals: 6 };
  return cached(`tracker:meta:${chain}:${token}`, 86400, async () => {
    const call = async fn => ERC20.decodeFunctionResult(fn, await rpc.evmRpc(chain, 'eth_call', [{ to: token, data: ERC20.encodeFunctionData(fn) }, 'latest']))[0];
    const [symbol, decimals] = await Promise.all([call('symbol').catch(() => null), call('decimals').catch(() => null)]);
    return { symbol: symbol ? String(symbol).slice(0, 20) : null, decimals: decimals === null ? null : Number(decimals) };
  });
}

/** The Transfer logs from or to any of the wallets, in blocks from..to. */
async function transferLogs(chain, wallets, from, to) {
  const range = { fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16) };
  const seen = new Map();
  for (let i = 0; i < wallets.length; i += WALLETS_PER_CALL) {
    const group = wallets.slice(i, i + WALLETS_PER_CALL).map(pad32);
    // One after the other: keyless endpoints rate-limit bursts.
    const out = await rpc.evmTopicLogs(chain, { ...range, topics: [TRANSFER, group] });
    const inn = await rpc.evmTopicLogs(chain, { ...range, topics: [TRANSFER, null, group] });
    for (const l of [...out, ...inn]) seen.set(`${l.transactionHash}:${Number(l.logIndex)}`, l);
  }
  return [...seen.values()];
}

const ZERO = '0x0000000000000000000000000000000000000000';
const WITHDRAWAL = ethers.id('Withdrawal(address,uint256)'); // WETH / WBNB unwrapped
const FOURMEME_MANAGER = '0x5c952063c7fc8610ffdb798152d69f0b9550762b'; // four.meme's curve pays BNB out itself

/**
 * The buys and sells in a set of Transfer logs, for the followed wallets.
 * When the logs alone can't tell a trade from something else, txOf(hash)
 * gives the transaction ({ from, to, value }) and receiptOf(hash) its receipt.
 */
async function tradesIn(chain, logs, walletSet, txOf, receiptOf) {
  const quote = QUOTE[chain] || {};
  const byTx = new Map();
  for (const l of logs) {
    // ERC-20 only: three topics and a 32-byte amount (ERC-721 puts its token id in a fourth topic).
    if (!l.topics || l.topics.length !== 3 || String(l.data || '').length !== 66) continue;
    const token = lower(l.address); const from = unpad(l.topics[1]); const to = unpad(l.topics[2]); const amount = BigInt(l.data);
    for (const [wallet, sign] of [[from, -1n], [to, 1n]]) {
      if (!walletSet.has(wallet) || from === to) continue;
      const key = `${l.transactionHash}|${wallet}`;
      if (!byTx.has(key)) byTx.set(key, { tx: l.transactionHash, block: Number(l.blockNumber), wallet, net: new Map(), burnt: false, minted: new Set() });
      const e = byTx.get(key);
      e.net.set(token, (e.net.get(token) || 0n) + sign * amount);
      if (sign < 0n && (to === token || to === ZERO)) e.burnt = true; // burnt (an LP token when liquidity comes out, a debt token repaid): not a sale
      if (sign > 0n && from === ZERO) e.minted.add(token); // minted to it (vault or pool shares, a loan's debt token): not a buy
    }
  }
  const trades = [];
  for (const e of byTx.values()) {
    if (e.burnt || e.minted.size) continue; // liquidity added or removed, a deposit, a loan or a repayment
    const moves = [...e.net].filter(([, v]) => v !== 0n);
    const got = moves.filter(([t, v]) => v > 0n && !quote[t]);
    const gave = moves.filter(([t, v]) => v < 0n && !quote[t]);
    if (!got.length && !gave.length) continue;
    const qIn = moves.find(([t, v]) => v > 0n && quote[t]);
    const qOut = moves.find(([t, v]) => v < 0n && quote[t]);
    const hasIn = moves.some(([, v]) => v > 0n); const hasOut = moves.some(([, v]) => v < 0n);
    let native = null;
    if (hasIn && hasOut) {
      // A swap only if the wallet sent the transaction itself (trade service second audit, TS-1): anyone's contract can
      // log a Transfer out of the wallet without moving anything, and send it a little of another coin, which would
      // read as the wallet buying that coin, and start every automatic copy of the wallet. Read from the receipt (its
      // `from`; the stream has it in hand already). A receipt that can't be read throws, so the read keeps its cursor
      // and tries the block again: a followed wallet's sale is never dropped for a lookup that failed (#272 review).
      const r = await receiptOf(e.tx);
      if (!r) throw new Error(`the receipt of ${e.tx} couldn't be read yet`);
      if (lower(r.from) !== e.wallet) continue;
    }
    if (!hasOut) {
      // Only received: a buy only if the wallet sent the transaction and paid ETH or BNB with it.
      const tx = await txOf(e.tx).catch(() => null);
      if (!tx || lower(tx.from) !== e.wallet) continue; // an airdrop, a transfer in, or someone else's call
      const value = BigInt(tx.value || 0);
      if (value === 0n) continue; // nothing paid: a claim, not a buy
      native = { native: true, amount: value };
    } else if (!hasIn) {
      // Only sent: a sale only if ETH or BNB came back, which the receipt shows (the router unwrapping
      // WETH or WBNB, or four.meme's curve paying out). Otherwise it's a transfer, a deposit or a repayment.
      const r = await receiptOf(e.tx).catch(() => null);
      if (!r || lower(r.from) !== e.wallet || gave.some(([t]) => t === lower(r.to))) continue;
      const unwrapped = NATIVE[chain]?.wrapped ? (r.logs || []).filter(l => lower(l.address) === NATIVE[chain].wrapped && l.topics?.[0] === WITHDRAWAL) : [];
      const curve = chain === 'bsc' && (r.logs || []).some(l => lower(l.address) === FOURMEME_MANAGER);
      if (!unwrapped.length && !curve) continue;
      native = { native: true, amount: unwrapped.length ? BigInt(unwrapped[unwrapped.length - 1].data) : null };
    }
    const leg = q => (q ? { token: q[0], amount: q[1] < 0n ? -q[1] : q[1] } : null);
    for (const [token, v] of got) trades.push({ chain, tx: e.tx, block: e.block, wallet: e.wallet, side: 'buy', token, amount: v, other: leg(qOut) || leg(gave[0]) || native || { native: true, amount: null } });
    for (const [token, v] of gave) trades.push({ chain, tx: e.tx, block: e.block, wallet: e.wallet, side: 'sell', token, amount: -v, other: leg(qIn) || leg(got[0]) || native || { native: true, amount: null } });
  }
  return trades;
}

const fmt = (raw, decimals) => (raw === null || decimals === null || decimals === undefined ? null : Number(ethers.formatUnits(raw, decimals)));

/** A trade made readable: amounts in whole tokens, symbols, and about how much it was worth. */
async function describe(t) {
  const meta = await tokenMeta(t.chain, t.token).catch(() => ({ symbol: null, decimals: null }));
  let other;
  if (t.other.native) other = { native: true, symbol: NATIVE[t.chain].symbol, amount: fmt(t.other.amount, 18) };
  else {
    const m = await tokenMeta(t.chain, t.other.token).catch(() => ({ symbol: null, decimals: null }));
    other = { token: t.other.token, symbol: m.symbol || QUOTE[t.chain]?.[t.other.token] || null, amount: fmt(t.other.amount, m.decimals) };
  }
  const amount = fmt(t.amount, meta.decimals);
  // Worth: from what was paid or received when that's priced (ETH, a stablecoin), else from the token's own price.
  let usd = null;
  try {
    const otherId = other.native ? `${t.chain}:${NATIVE[t.chain].wrapped || NATIVE[t.chain].priced}` : `${t.chain}:${other.token}`;
    const tokenId = `${t.chain}:${t.token}`;
    const p = await within(prices.usdPrices([otherId, tokenId]), 5000, 'DefiLlama');
    if (other.amount !== null && p[otherId]) usd = other.amount * p[otherId];
    else if (amount !== null && p[tokenId]) usd = amount * p[tokenId];
  } catch { /* not priced: shown without a dollar value */ }
  return { ...t, symbol: meta.symbol, amount_whole: amount, other, usd: usd === null ? null : Math.round(usd * 100) / 100 };
}

/* ── alerts ── */

const scan = (chain, token) => cached(`tracker:scan:${chain}:${token}`, 300, () => require('./tokenRisk').scanToken({ chain, token_address: token }));

/** The checks a buy alert carries, each with its source; one that didn't run says why. */
async function checksFor(chain, token) {
  const [s, b] = await Promise.allSettled([
    within(scan(chain, token), CHECK_MS, 'the token check'),
    within(require('./launches').forTrade({ chain, token }), CHECK_MS, 'the bundle check'),
  ]);
  const reasons = [];
  let verdict = null;
  if (s.status === 'fulfilled' && !s.value.error) {
    verdict = s.value.verdict;
    const worst = s.value.flags.find(f => f.severity !== 'info');
    reasons.push({ text: `RektBull's token check: ${verdict}${worst ? `. ${worst.title}` : ''}`, source: worst?.source || 'RektBull token check (0x, GoPlus, verified source)' });
  } else {
    reasons.push({ text: `RektBull's token check didn't run here (${s.status === 'fulfilled' ? s.value.error : s.reason.message}); it runs again before any buy on the Trade desk`, source: 'RektBull' });
  }
  if (b.status === 'fulfilled') {
    if (b.value.young) reasons.push({ text: `Bundle check (a token under a week old): ${b.value.risk === 'unknown' ? b.value.detail : b.value.detail || b.value.risk}`, source: 'Launch Safety (early buyers\' funding, read from the chain and its explorer)' });
  } else {
    reasons.push({ text: `The bundle check didn't run here (${b.reason.message}); it runs before any buy of a young token on the Trade desk`, source: 'Launch Safety' });
  }
  return { verdict, bundle: b.status === 'fulfilled' ? b.value.risk : 'unknown', reasons };
}

const money = n => (n === null || n === undefined ? null : n >= 1000 ? `$${Math.round(n).toLocaleString('en-US')}` : `$${n.toFixed(2)}`);
const num = n => (n === null ? 'an amount it couldn\'t read' : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1000 ? Math.round(n).toLocaleString('en-US') : String(Number(n.toPrecision(4))));

/** The alert for one trade, for one follower (`f`: their label and copy settings, or just a label). */
function alertFor(d, f, checks) {
  const label = f && typeof f === 'object' ? f.label : f || null;
  const copy = d.side === 'buy' && f && typeof f === 'object' ? copyOf(f) : null;
  const who = label || short(d.wallet);
  const sym = d.symbol || short(d.token);
  const chainName = chainOf(d.chain).label;
  const verb = d.side === 'buy' ? 'bought' : 'sold';
  const otherText = d.other.amount === null ? (d.other.native ? `for ${d.other.symbol}` : '') : `${d.side === 'buy' ? 'for' : 'for'} ${num(d.other.amount)} ${d.other.symbol || short(d.other.token)}`;
  const worth = money(d.usd);
  const reasons = [
    { text: `${who} ${verb} ${num(d.amount_whole)} ${sym} ${otherText}${worth ? ` (about ${worth})` : ''}`.replace(/\s+/g, ' ').trim(), source: `transaction ${short(d.tx)} on ${chainName}, read from the chain${d.chain === 'solana' ? ' (its balances before and after)' : ''}` },
    ...(checks ? checks.reasons : []),
  ];
  return {
    wallet: d.wallet, kind: 'wallet_trade',
    severity: d.side === 'buy' && checks?.verdict === 'critical' ? 'high' : 'medium',
    title: `${who} ${verb} ${sym} on ${chainName}${d.side === 'buy' && checks?.verdict === 'critical' ? ' (token check: critical)' : ''}${copy ? `: copy it for $${copy.usd}?` : ''}`,
    detail: {
      reasons, side: d.side, label: label || null,
      token: { chain: d.chain, token: d.token, symbol: d.symbol }, amount: d.amount_whole, other: d.other, usd: d.usd,
      tx: d.tx, tx_url: chainOf(d.chain).explorerTx(d.tx),
      link: copy ? copyLink(d.chain, d.token, d.wallet, copy) : d.side === 'buy' ? tradeLink(d.chain, d.token) : tokenLink(d.chain, d.token),
      ...(copy ? { copy } : {}),
      ...(checks ? { checks: { verdict: checks.verdict, bundle: checks.bundle } } : {}),
    },
    dedupe: `wt:${d.chain}:${d.tx}:${d.wallet}:${d.token}:${d.side}`,
  };
}

/* ── the loop ── */

/** The EVM wallets someone follows with the tracker's alerts on. */
async function walletsWatched() {
  const { rows } = await db.query(
    `SELECT DISTINCT f.address FROM followed_wallets f
     LEFT JOIN agent_settings s ON s.account_id = f.account_id AND s.agent = 'wallet_tracker'
     WHERE f.family = 'evm' AND COALESCE(s.enabled, true)`);
  return rows.map(r => r.address);
}

async function followersOf(address) {
  const { rows } = await db.query(
    `SELECT f.account_id, f.label, ${COPY_FIELDS.map(c => `f.${c}`).join(', ')} FROM followed_wallets f
     LEFT JOIN agent_settings s ON s.account_id = f.account_id AND s.agent = 'wallet_tracker'
     WHERE f.address = $1 AND COALESCE(s.enabled, true)`, [address]);
  return rows;
}

/** Seconds per block on a chain, measured over its last 1,000 blocks (an hour). Base is now ~0.2 s. */
function secondsPerBlock(chain, head) {
  return cached(`tracker:pace:${chain}`, 3600, async () => {
    const [a, b] = await Promise.all([head, head - 1000].map(n => rpc.evmRpc(chain, 'eth_getBlockByNumber', ['0x' + n.toString(16), false])));
    const s = (Number(a?.timestamp) - Number(b?.timestamp)) / 1000;
    if (!Number.isFinite(s)) throw new Error(`${chain}: block times unreadable`); // never cached as a pace
    return Math.max(0.05, s);
  });
}

/** Runs fn over items, n at a time. */
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

/** Reads one chain from where it was left, records the trades, and raises the alerts. */
async function tickChain(chain, wallets, budget) {
  // The cursor, and the database's clock before the newest block is asked for: every block after it came after that
  // moment, so it's what the cursor is stamped with (not the write's time, which is after the read's work).
  const askedAt = Date.now(); // before the query: its own wait counts toward the last read's age
  const { rows: [cur] } = await db.query(
    `SELECT clock_timestamp() AS seen_at, c.block, EXTRACT(EPOCH FROM clock_timestamp() - c.updated_at)::float AS since_s
       FROM (SELECT 1) one LEFT JOIN wallet_tracker_cursors c ON c.chain = $1`, [chain]);
  const head = Number(await rpc.evmRpc(chain, 'eth_blockNumber', []));
  let from = cur.block != null ? Number(cur.block) + 1 : head;
  if (from > head) return { chain, blocks: 0, trades: 0 };
  let copyBuys = true;
  if (head - from > 50) {
    // Block times unreadable: every missed block came after the last read asked for the newest block (the cursor), so
    // if that was within MAX_BEHIND_S they're all young enough and the read goes on from the cursor (a sale or an
    // alert in them isn't lost). Otherwise how old they are can't be told, so they're treated as too old (their
    // trades could start copies at today's prices) and the read starts again from the newest block, as when it's too
    // far behind. Never stuck on it either: the next read goes on from there.
    const { pace, err } = await secondsPerBlock(chain, head).then(p => ({ pace: p }), e => ({ err: e || new Error('no answer') }));
    // The last read's age now, after the lookup's wait, not when the cursor was read.
    const lastRead = Number(cur.since_s) + (Date.now() - askedAt) / 1000;
    const tooOld = err ? !(lastRead <= MAX_BEHIND_S) : !(head - from <= Math.ceil(MAX_BEHIND_S / pace));
    if (err) logger.warn('wallet tracker: block times unreadable', { chain, error: err.message, last_read_s: lastRead, reading_on: !tooOld });
    // Read on without block times: the last read's time is no proof of the trades' age (a node can give a newest
    // block that's minutes old), so they're recorded, alerted and their sales fire the copies' exits, but no buy in
    // them starts an automatic copy.
    if (err && !tooOld) copyBuys = false;
    if (tooOld) {
      logger.warn('wallet tracker: behind, starting again from the newest block', { chain, skipped: head - from });
      from = head;
    }
  }
  const logs = await transferLogs(chain, wallets, from, head);
  // An answer of "not found" (a node behind the one that gave the logs) isn't kept: asked again, not read as nothing for
  // ten minutes (the stream shares these keys, #272 review).
  const orThrow = what => v => { if (!v) throw new Error(`${what} not found yet`); return v; };
  const txOf = hash => cached(`tracker:tx:${chain}:${hash}`, 600, () => rpc.evmRpc(chain, 'eth_getTransactionByHash', [hash]).then(orThrow('the transaction')));
  const receiptOf = hash => cached(`tracker:receipt:${chain}:${hash}`, 600, () => rpc.evmRpc(chain, 'eth_getTransactionReceipt', [hash]).then(orThrow('the receipt')));
  const found = await module.exports.tradesIn(chain, logs, new Set(wallets), txOf, receiptOf);
  const { trades } = await record(chain, found, budget, { copyBuys });
  await db.query(
    `INSERT INTO wallet_tracker_cursors (chain, block, updated_at) VALUES ($1, $2, $3)
     ON CONFLICT (chain) DO UPDATE SET block = EXCLUDED.block, updated_at = EXCLUDED.updated_at`, [chain, head, cur.seen_at]);
  return { chain, blocks: head - from + 1, trades };
}

/**
 * Records the trades found on a chain (read by tickChain, or pushed: services/walletStream.js) and acts on the new
 * ones. Recorded first (a trade seen before is skipped, so one both pushed and read is acted on once), then the copies
 * and the alerts at once, neither waiting for the other: a slow block-time lookup for a copy holds up no alert.
 */
async function record(chain, found, budget, { source = 'read', copyBuys = true } = {}) {
  if (!found.length) return { trades: 0 };
  // Those recorded already (the backstop reading what the stream had) aren't described again.
  const { rows: known } = await db.query(
    `SELECT tx_hash, wallet, token, side FROM wallet_trades WHERE chain = $1 AND tx_hash = ANY($2::text[])`, [chain, [...new Set(found.map(d => d.tx))]]);
  const seen = new Set(known.map(k => `${k.tx_hash}|${k.wallet}|${k.token}|${k.side}`));
  const fresh = [];
  for (const d of await pool(found.filter(d => !seen.has(`${d.tx}|${d.wallet}|${d.token}|${d.side}`)), 4, describe)) {
    const { rows } = await db.query(
      `INSERT INTO wallet_trades (chain, wallet, tx_hash, block, side, token, symbol, amount, other, usd)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (chain, tx_hash, wallet, token, side) DO NOTHING RETURNING id`,
      [chain, d.wallet, d.tx, d.block, d.side, d.token, d.symbol, d.amount_whole, JSON.stringify(d.other), d.usd]);
    if (rows.length) fresh.push(d);
  }
  const [copied, alerted] = await Promise.allSettled([startCopies(chain, fresh, { source, copyBuys }), sendAlerts(chain, fresh, budget, source)]);
  for (const r of [copied, alerted]) if (r.status === 'rejected') throw r.reason;
  return { trades: fresh.length };
}

/** The copies' side of record(): the exits a sale fires, then the automatic copies of fresh buys. */
async function startCopies(chain, fresh, { source, copyBuys }) {
  // Every sale fires the copies' stop-losses that sell with this wallet, alerted or not.
  for (const d of fresh.filter(x => x.side === 'sell')) await copySold(d);
  // Every buy someone copies automatically, with a copy budget: on BNB Chain or Base (trade/memeBudgets.js), and on
  // every EVM chain in DEX pools (trade/dexBudgets.js). Not when the buys' age can't be told (copyBuys false: read
  // without block times): they're recorded and alerted only. And only a buy whose own block is at most MAX_BEHIND_S
  // old, by that block's time: not the newest block's number (a node can give one minutes old) nor how far behind the
  // read was. A block time that can't be read: not copied.
  const newBuys = await copiedAutomatically(chain, fresh.filter(x => x.side === 'buy'));
  if (!newBuys.length) return;
  if (!copyBuys) return logger.warn('wallet tracker: buys of unknown age; not copied automatically', { chain, source, buys: newBuys.length });
  const buysToCopy = await youngEnough(chain, newBuys);
  // Each signal carries its buy's deadline (notAfter): it's created only if that hasn't passed when the row is written,
  // however long the lookups above and the handlers' own took.
  if (['base', 'bsc'].includes(chain)) for (const { d, notAfter } of buysToCopy) await require('../trade/memeBudgets').onFollowedBuy(chain, d.wallet, d.token, d.tx, { notAfter });
  for (const { d, notAfter } of buysToCopy) await require('../trade/dexBudgets').onFollowedBuy(chain, d, { notAfter });
}

/**
 * The buys that may start an automatic copy: a copy service is on here, and someone copies the wallet automatically.
 * Only these need their block's time (the handlers check the budgets themselves).
 */
async function copiedAutomatically(chain, buys) {
  const meme = env.memeBudgetsEnabled && ['base', 'bsc'].includes(chain), dex = !!env.dexBudgetsEnabled;
  if (!buys.length || !(meme || dex)) return [];
  // Followed with auto_copy by an account that has a copy budget open on this chain (the handlers' own condition), so
  // switching auto_copy on alone makes no lookups.
  const { rows } = await db.query(
    `SELECT DISTINCT f.address FROM followed_wallets f
      WHERE f.address = ANY($1::text[]) AND f.auto_copy AND (
        ($2 AND EXISTS (SELECT 1 FROM meme_budgets b WHERE b.account_id = f.account_id AND b.kind = 'copy' AND b.state = 'open' AND b.valid_until > now() AND b.chain = $4))
        OR ($3 AND EXISTS (SELECT 1 FROM dex_budgets b WHERE b.account_id = f.account_id AND b.state = 'open' AND b.valid_until > now() AND b.chain = $4)))`,
    [[...new Set(buys.map(d => d.wallet))], meme, dex, chain]);
  const copied = new Set(rows.map(r => r.address));
  return buys.filter(d => copied.has(d.wallet));
}

/** The alerts' side of record(): the checks for the new buys, each token once and several at a time, then one alert per follower. */
async function sendAlerts(chain, fresh, budget, source) {
  const toAlert = fresh.slice(0, Math.max(0, budget.left));
  budget.left -= toAlert.length;
  if (fresh.length > toAlert.length) logger.warn('wallet tracker: too many trades at once; recorded, not alerted', { chain, source, not_alerted: fresh.length - toAlert.length });
  const buys = [...new Set(toAlert.filter(d => d.side === 'buy').map(d => d.token))];
  const checks = Object.fromEntries(await pool(buys, 4, async token => [token, await checksFor(chain, token)]));
  for (const d of toAlert) {
    for (const f of await followersOf(d.wallet)) await require('./myAgents').raise(f.account_id, [alertFor(d, f, checks[d.token] || null)]);
  }
}

/**
 * The buys whose block is at most MAX_BEHIND_S old by its own time, each with its deadline (notAfter: that block's
 * time plus MAX_BEHIND_S, in seconds); the rest are logged and left uncopied. Each block is asked for once per batch,
 * a failure too, several at a time, and all of them within LOOKUP.ms: a time not read by then counts as unknown, and
 * no lookup starts after it. One timer for the batch ends the lookups under way and marks the time up, before any of
 * them hears of it, so a lookup that ends with the time can't let another start (a timer per lookup, with the clock
 * read again, could: a timer can fire a millisecond before the clock shows its time).
 */
async function youngEnough(chain, buys) {
  const late = () => new Error(`the block times for copies took longer than ${LOOKUP.ms / 1000} seconds`);
  let over = false, timer;
  const timeUp = new Promise(resolve => { timer = setTimeout(() => { over = true; resolve(); }, LOOKUP.ms); });
  const times = new Map(); // block -> its time, or why it couldn't be read
  const timeOf = block => {
    if (!times.has(block)) {
      // None started once the time is up (here, or after the cache was read): an answer then would be of no use.
      times.set(block, over ? Promise.resolve(late()) : Promise.race([
        cached(`tracker:blocktime:${chain}:${block}`, 3600, async () => {
          if (over) throw late();
          const b = await rpc.evmRpc(chain, 'eth_getBlockByNumber', ['0x' + block.toString(16), false]);
          const t = Number(b?.timestamp);
          if (!Number.isFinite(t) || t <= 0) throw new Error(`${chain}: block ${block} time unreadable`); // never cached
          return t;
        }),
        timeUp.then(() => { throw late(); }),
      ]).catch(err => err));
    }
    return times.get(block);
  };
  // Each buy's age is taken as soon as its block's time is in.
  try {
    const checked = await pool(buys, 4, async d => {
      const t = Number.isSafeInteger(Number(d.block)) && Number(d.block) > 0 ? await timeOf(Number(d.block)) : new Error('no block');
      const age = t instanceof Error ? null : Date.now() / 1000 - t;
      if (age !== null && age <= MAX_BEHIND_S) return { d, notAfter: t + MAX_BEHIND_S };
      logger.warn('wallet tracker: buy too old or of unknown age; not copied automatically', { chain, tx: d.tx, block: d.block, age_s: age, error: t instanceof Error ? t.message : undefined });
      return null;
    });
    return checked.filter(Boolean);
  } finally { clearTimeout(timer); }
}

/**
 * A followed wallet sold a coin: the stop-losses placed with copies of its buys that sell with it fire (on Solana
 * in the order program, on BNB Chain and Base in the Meme Router). They sell at the market, never below their own
 * floor. Only wallets someone follows are read, so a copy's stop-loss sells with the wallet while it's followed.
 */
async function copySold(d, only = null, client = null) {
  const reason = { copy: { wallet: d.wallet, tx: d.tx, tx_url: chainOf(d.chain)?.explorerTx(d.tx) || null }, text: `${short(d.wallet)} sold ${d.symbol || short(d.token)}` };
  if (client) {
    // A Solana sale that waited for its confirmation (solanaTracker.fire): both exits requested in its transaction, and
    // a failure thrown, so the sale stays pending and is fired again (#206 review).
    await require('../trade/sniper').copySellSignal(d.wallet, d.token, only?.positions ?? null, client);
    return require('../trade/solanaOrders').copySellSignal(d.wallet, d.token, reason, only?.orders ?? null, client);
  }
  try {
    if (d.chain === 'solana') {
      // Automatic copies' positions (copy budgets) sell now too, never below their budget's floor. `only`: a sale that
      // waited for its confirmation sells only the copies open when it was seen (solanaTracker.js).
      await require('../trade/sniper').copySellSignal(d.wallet, d.token, only?.positions).catch(err => logger.warn('wallet tracker: automatic copies not sold', { wallet: d.wallet, token: d.token, error: err.message }));
      return await require('../trade/solanaOrders').copySellSignal(d.wallet, d.token, reason, only?.orders);
    }
    if (d.chain !== 'solana') await require('../trade/dexBudgets').copySellSignal(d.chain, d.wallet, d.token).catch(err => logger.warn('wallet tracker: automatic copies not sold', { wallet: d.wallet, token: d.token, error: err.message }));
    if (['base', 'bsc'].includes(d.chain)) {
      await require('../trade/memeBudgets').copySellSignal(d.chain, d.wallet, d.token).catch(err => logger.warn('wallet tracker: automatic copies not sold', { wallet: d.wallet, token: d.token, error: err.message }));
      return await require('../trade/memeOrders').copySellSignal(d.chain, d.wallet, d.token, reason);
    }
  } catch (err) {
    logger.warn('wallet tracker: copy stop-losses not fired', { chain: d.chain, wallet: d.wallet, token: d.token, error: err.message });
  }
  return 0;
}

const lastRead = new Map(); // chain -> when the tracker last read it itself (ms)

/**
 * How many more trades may be alerted now: ALERTS_PER_TICK every 5 seconds, shared by every chain and by the pushed
 * trades (services/walletStream.js), as when every chain was read in one pass. The rest are recorded and shown.
 */
let alerts = { at: 0, left: ALERTS_PER_TICK };
function alertWindow(now = Date.now()) {
  // Reset in place: a pass still recording under the last window charges the same budget, never a second one.
  if (now - alerts.at >= 5000) { alerts.at = now; alerts.left = ALERTS_PER_TICK; }
  return alerts;
}

/**
 * One pass over the chains that are due (the worker runs it every 5 seconds): a chain whose Transfers are pushed
 * (services/walletStream.js) is read itself every `backstop_s`, and at once after its connection opens; any other,
 * every `poll_s`.
 */
async function tick() {
  if (agentStates.isOff('wallet_tracker')) return [];
  const wallets = await walletsWatched();
  if (!wallets.length) return [];
  const stream = require('./walletStream');
  const chains = tracked();
  const pace = await stream.paces(chains);
  const now = Date.now();
  // Polled every 5 seconds: every run (the job's own pace). Slower: when due, with a second's slack.
  const due = chains.filter(c => pace[c] <= 5 || now - (lastRead.get(c) || 0) >= pace[c] * 1000 - 1000);
  const budget = alertWindow();
  const marks = Object.fromEntries(due.map(c => [c, stream.mark(c)])); // the catch-ups these reads answer
  const out = await Promise.allSettled(due.map(c => tickChain(c, wallets, budget)));
  return out.map((r, i) => {
    if (r.status === 'rejected') {
      logger.warn('wallet tracker: a chain couldn\'t be read', { chain: due[i], error: r.reason.message });
      return { chain: due[i], error: r.reason.message };
    }
    lastRead.set(due[i], now);
    stream.read(due[i], marks[due[i]]);
    return r.value;
  });
}

module.exports = {
  setAutoCopy, _lastRead: lastRead,
  follow, unfollow, setCopy, followed, copySold, list, tick, tickChain, record, tradesIn, describe, alertFor, checksFor, parseAddress, transferLogs,
  walletsWatched, tracked, alertWindow, secondsPerBlock, TrackerRefused, CHAINS, QUOTE, NATIVE, WALLET_LIMIT, MAX_BEHIND_S, LOOKUP, KEEP_DAYS, ALERTS_PER_TICK,
};
