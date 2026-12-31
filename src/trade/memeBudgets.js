/**
 * Budgets on BNB Chain and Base (docs/BUDGET_ORDERS.md "BNB Chain and Base", docs/SNIPER.md): the graduation sniper
 * and automatic copy buys, within limits RektBull's Meme Budgets contract enforces, and their exits. The EVM twin of
 * trade/sniper.js.
 *
 * The user opens a budget from their own wallet: it wraps the native coin if needed, approves the contract for the
 * budget's quote asset (WBNB, WETH or VIRTUAL) and calls openBudget. RektBull's executor then chooses the coins:
 *   - snipe: a four.meme coin graduating to PancakeSwap (BNB Chain), or a Virtuals coin graduating to Uniswap (Base,
 *     in VIRTUAL), checked while still on its curve (SNIPER_CHECK_AT_PCT sold) and again at graduation;
 *   - copy: a followed wallet's buy (the Wallet Tracker), checked the moment it's seen, on four.meme's curve or its
 *     PancakeSwap pool (BNB Chain), or Virtuals' curve or a Clanker coin's Uniswap v4 pool (Base).
 * It buys only coins that passed RektBull's checks. That's this service's rule, not the contract's, and the page says
 * so. Everything else (the amounts, the ceiling, the launchpads, the hold, the floor) is the contract's.
 *
 * Prices come from the contract itself: a buy simulated returns the coins it would deliver to the hold, and a sale
 * simulated with an impossible minimum reverts with what would reach the user (BelowMinimum or BelowFloor carry it),
 * after every fee and tax on the way. So one call values any venue the same way, and a trade's minimum is that, less
 * the slippage.
 *
 * Exits are the service's (take-profit, a stop-loss above the floor, a time limit, Meme Watch seeing launch-bundle
 * wallets sell, the copied wallet selling, Virtuals' controls reaching a Virtuals coin or the hold: virtualsControls.js),
 * never below the contract's floor, never blocked by a pause.
 *
 * The executor is its own KMS key (KMS_MEME_BUDGET_EXECUTOR_KEY_VERSION), sending one transaction at a time under a
 * Postgres advisory lock; on BNB Chain to privacy RPCs first (privateSend.js), as the Meme Router's fills are.
 */
const { ethers } = require('ethers');
const env = require('../config/env');
const db = require('../config/db');
const logger = require('../config/logger');
const usage = require('../providers/usage');
const { cached } = require('../lib/cache');
const { rpcUrls } = require('../providers/chains');
const privateSend = require('./privateSend');
const tx = require('./memeBudgetTx');
const params = require('./memeBudgetParams');
const { CHAINS } = require('./memeOrders');
const { TradeBlocked } = require('./zeroex');
const { RISK_LINE } = require('../lib/risk'); // the line after every "most you can lose"

const COPY_CHANNEL = 'rektbull_meme_copy'; // a followed wallet bought, and someone copies it (payload: the signal's id)
const EXIT_CHANNEL = 'rektbull_meme_exit'; // a followed wallet sold: its copies sell now
const COPY_MAX_AGE_S = 300; // the Wallet Tracker reads BNB Chain and Base every few seconds; an older signal isn't a copy
// A signal from the wallet tracker carries its buy's deadline (not_after: the buy's block time plus two minutes); past
// it, by the database's clock, it isn't taken; checked again once the checks are done, and before each buy is recorded
// and signed (the buys after it then stop).
const PAST_DEADLINE = 'The copied buy was over 2 minutes old: a late copy isn\'t a copy.';
// A send refused because the node already has the transaction, or its nonce is already used.
const ALREADY_OUT = /already known|known transaction|nonce too low|nonce has already been used/i;
// ethers wraps a reply it doesn't recognize ("already known" among them) as "could not coalesce error", keeping the
// node's own words in err.error, so those are read too.
const alreadyOut = err => [err?.shortMessage, err?.message, err?.error?.message, err?.info?.error?.message]
  .some(m => typeof m === 'string' && ALREADY_OUT.test(m));
const pastDeadline = async notAfter => notAfter != null && (await db.query('SELECT clock_timestamp() > $1::timestamptz AS late', [notAfter])).rows[0].late;
const SOLD_SINCE = 'The wallet it copied has sold the coin since.';
// Whether the followed wallet sold the coin in the copied buy's block or a later one (wallet_trades is written before any
// signal or sale reaches the budgets). By block, not by when each was recorded: a sale whose receipt was read late is
// recorded after later buys. A sale in the buy's own block counts: two trades in one block can't be ordered from what's
// recorded, and a buy its wallet may have sold already isn't worth copying. SQL, for a position's own writes too;
// $1 chain, $2 wallet, $3 token, $4 the copied buy's transaction.
const SOLD_AFTER_SQL = (c, w, tk, block) => `EXISTS (SELECT 1 FROM wallet_trades s WHERE s.chain = ${c} AND s.wallet = ${w} AND s.token = ${tk} AND s.side = 'sell' AND s.block >= ${block})`;
const BUY_BLOCK_SQL = (c, w, tk, tx) => `(SELECT max(block) FROM wallet_trades WHERE chain = ${c} AND tx_hash = ${tx} AND wallet = ${w} AND token = ${tk} AND side = 'buy')`;
const SOLD_SINCE_SQL = (c, w, tk, tx) => SOLD_AFTER_SQL(c, w, tk, BUY_BLOCK_SQL(c, w, tk, tx));
const soldSince = async (chain, wallet, token, tx) => (await db.query(`SELECT ${SOLD_SINCE_SQL('$1::text', '$2::text', '$3::text', '$4::text')} AS sold`, [chain, wallet, token, tx])).rows[0].sold;
// An open copy (alias p) whose wallet has sold since the copied buy, by the block kept with the position (wallet_trades
// rows go after 35 days; a copy can stay open longer), with no sale requested: checked on the row as it is when it's
// written, so a newer copy recorded on the position meanwhile is judged by its own buy.
const POSITION_SOLD_SQL = `p.state = 'open' AND p.sell_requested IS NULL AND p.copy_wallet IS NOT NULL AND p.copied_block IS NOT NULL
  AND ${SOLD_AFTER_SQL('p.chain', 'p.copy_wallet', 'p.token', 'p.copied_block')}`;
const SOLD_TEXT_SQL = `'the wallet it copied (' || left(p.copy_wallet, 6) || '…' || right(p.copy_wallet, 4) || ') sold'`;
const notifyExits = rows => Promise.all([...new Set(rows.map(r => r.token))].map(t => db.query('SELECT pg_notify($1, $2)', [EXIT_CHANNEL, t]).catch(() => {})));
// After a copy's buy and position are recorded: a sale the tracker recorded while that commit was under way (its
// copySellSignal found no position yet, and the position's own write didn't see the sale) is requested now, if the
// position still holds this copy.
async function soldWhileRecorded(positionId, copiedTx) {
  if (!positionId || !copiedTx) return;
  const { rows } = await db.query(
    `UPDATE meme_budget_positions p SET sell_requested = ${SOLD_TEXT_SQL}, next_attempt_at = NULL
      WHERE p.id = $1 AND p.copied_tx = $2 AND ${POSITION_SOLD_SQL} RETURNING p.token`, [positionId, copiedTx]);
  await notifyExits(rows);
}
// Every pass: the same, for every open copy. The tracker's signal and soldWhileRecorded request a sale as it's recorded;
// this finds one they missed (a restart between the buy's commit and its check, the check's query failing). One
// statement, so it's never written on the strength of a row read earlier.
async function missedSales() {
  const { rows } = await db.query(
    `UPDATE meme_budget_positions p SET sell_requested = ${SOLD_TEXT_SQL}, next_attempt_at = NULL
      WHERE p.id IN (SELECT p.id FROM meme_budget_positions p WHERE ${POSITION_SOLD_SQL} LIMIT 200) AND ${POSITION_SOLD_SQL} RETURNING p.token`);
  await notifyExits(rows);
  return rows.length;
}
const LOCK_ID = 727004; // one sender at a time for the executor's nonces
const BUYS_PER_SIGNAL = 200;
const EXITS_PER_TICK = 20;
const STOP_MARGIN_PCT = 5;
const NOT_SEEN_MS = 30 * 60_000;
const NOOP_GIVE_UP_MS = 2 * 60 * 60_000; // a privately sent trade not seen: a no-op at its nonce until then
const SOL_DEFAULTS = { buy_sol: 0.1, day_sol: 0.5, total_sol: 1 }; // Solana's defaults (agreed with the owner), in dollars here
const DEFAULTS = { buys_per_day: 5, days: 7, ceiling_multiple: 1.5, max_loss_pct: 50, take_profit_x: 2, max_hold_hours: 24 };
const KIND_NAMES = { snipe: 'graduation sniper', copy: 'copy' };
const ZERO = ethers.ZeroAddress;

const lp = () => require('../services/launchpads');
const addr = a => /^0x[0-9a-f]{40}$/.test(String(a || '').toLowerCase());
const short = a => `${a.slice(0, 6)}…${a.slice(-4)}`;
const refuse = (message, status = 422) => Object.assign(new TradeBlocked(message), { status });
const units = (n, d = 18) => ethers.parseUnits(Number(n).toFixed(Math.min(d, 12)), d);
const whole = (raw, d = 18) => Number(ethers.formatUnits(BigInt(raw), d));
const fmt = n => n.toLocaleString('en-US', { maximumFractionDigits: n < 1 ? 6 : 2 });
const two = n => { if (!n) return 0; const p = 10 ** (1 - Math.floor(Math.log10(Math.abs(n)))); return Math.round(n * p) / p; }; // two significant digits

/** The quote assets per chain, and the venues each trades on. */
function quotesOf(chain) {
  const c = CHAINS[chain];
  if (chain === 'bsc') return [{ address: c.wrapped.toLowerCase(), symbol: 'WBNB', native: 'BNB', wrapsNative: true, priceId: c.priceId, venues: [tx.VENUE.fourmeme_curve, tx.VENUE.v2] }];
  return [
    { address: c.wrapped.toLowerCase(), symbol: 'WETH', native: 'ETH', wrapsNative: true, priceId: c.priceId, venues: [tx.VENUE.clanker_v4] },
    { address: lp().VIRTUAL, symbol: 'VIRTUAL', native: null, wrapsNative: false, priceId: 'coingecko:virtual-protocol', venues: [tx.VENUE.virtuals_curve, tx.VENUE.v2] },
  ];
}
const quoteBy = (chain, address) => quotesOf(chain).find(q => q.address === String(address || '').toLowerCase()) || null;
const MIN_BUY_USD = 1; // a buy under a dollar isn't worth its network fee

/* ── Configuration and the chain ── */

/** { contracts: { chain: address }, executor } when budgets are on; else { off: why }. */
function config() {
  if (!env.memeBudgetsEnabled) return { off: 'Budgets on BNB Chain and Base open once RektBull\'s Meme Budgets contract has been audited and deployed.' };
  const contracts = {};
  for (const chain of Object.keys(CHAINS)) {
    const a = String(env.memeBudgets?.[chain] || '').toLowerCase();
    if (addr(a)) contracts[chain] = a;
  }
  if (!Object.keys(contracts).length) return { off: 'Budgets on BNB Chain and Base aren\'t set up here (MEME_BUDGETS).' };
  if (!addr(env.memeBudgetsExecutor)) return { off: 'Budgets on BNB Chain and Base aren\'t set up here (MEME_BUDGETS_EXECUTOR).' };
  return { contracts, executor: env.memeBudgetsExecutor.toLowerCase() };
}

const providers = new Map();
const rpcProvider = chain => {
  if (!providers.has(chain)) providers.set(chain, new ethers.JsonRpcProvider(rpcUrls(chain)[0], CHAINS[chain].chainId, { staticNetwork: true, cacheTimeout: -1 }));
  return providers.get(chain);
};
let providerFor = rpcProvider;
const provider = chain => providerFor(chain);

// Each read is counted against its RPC endpoint's daily limit and switch (usage.track; exits are never refused).
const rpcName = chain => { try { return `rpc:${new URL(rpcUrls(chain)[0]).hostname}`; } catch { return 'rpc'; } };
async function read(chain, to, iface, fn, args = []) {
  const raw = await usage.track(rpcName(chain), () => provider(chain).call({ to, data: iface.encodeFunctionData(fn, args) }));
  const r = iface.decodeFunctionResult(fn, raw);
  return r.length === 1 ? r[0] : r;
}
const B = tx.BUDGETS;
const ERC20 = tx.ERC20;
const virtuals = require('./virtualsControls');

// A user's hold: an address the contract derives from theirs (CREATE2), so it never changes; kept once read.
const holds = new Map();
async function holdOf(chain, contract, owner) {
  const key = `${chain}:${contract}:${owner}`;
  if (!holds.has(key)) holds.set(key, String(await read(chain, contract, B, 'holdOf', [owner])).toLowerCase());
  return holds.get(key);
}
/** A Virtuals coin on Base, on its curve or graduated to Uniswap v2 (the only coins budgets trade there in a v2 pool). */
const isVirtuals = (chain, venue) => chain === 'base' && (venue === tx.VENUE.virtuals_curve || venue === tx.VENUE.v2);
/** Virtuals' early warning for one user's hold (virtualsControls.js): what's changed from the usual, read from the coin. */
async function virtualsWarnings(chain, contract, owner, token, { fresh = false } = {}) {
  const c = await virtuals.controls(read, token, { owner, hold: await holdOf(chain, contract, owner) }, { fresh });
  return { controls: c, list: virtuals.warnings(c) };
}

/**
 * The contract as deployed, kept 10 minutes: code there, a fee of at most 1%, the chain's wrapped coin, and the
 * launchpads memeBudgetParams.js says (the contract can't be changed, so this only catches a wrong address).
 * Virtuals' contracts are upgradeable: when their code isn't what was checked, Virtuals' venues are off.
 */
async function contractCheck(chain, contract) {
  return cached(`meme:budgets:${chain}:${contract}`, 600, async () => {
    const c = CHAINS[chain];
    const p = params.PARAMS[chain];
    const code = await provider(chain).getCode(contract);
    if (!code || code === '0x') return { ok: false, why: `RektBull's Meme Budgets contract isn't deployed at ${contract} on ${c.label}.` };
    const [feeBps, feeWallet, wrapped, four, v2, bonding, clanker] = await Promise.all(
      ['FEE_BPS', 'FEE_WALLET', 'WRAPPED', 'FOURMEME_MANAGER', 'V2_FACTORY', 'VIRTUALS_BONDING', 'CLANKER_FACTORY'].map(fn => read(chain, contract, B, fn)));
    if (Number(feeBps) > 100) return { ok: false, why: `The Meme Budgets contract on ${c.label} charges ${Number(feeBps) / 100}%, more than RektBull's 1%: not used.` };
    const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
    if (!same(wrapped, p.wrapped) || !same(four, p.fourMemeManager) || !same(v2, p.v2Factory) || !same(bonding, p.virtualsBonding) || !same(clanker, p.clankerFactory)) {
      return { ok: false, why: `The Meme Budgets contract on ${c.label} wasn't deployed with RektBull's settings (memeBudgetParams.js): not used.` };
    }
    let virtualsWhy = null;
    const expected = chain === 'base' ? require('./memeRouterParams').PARAMS.base.implementations || {} : {};
    for (const [proxy, impl] of Object.entries(expected)) {
      const now = '0x' + String(await provider(chain).getStorage(proxy, '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc')).slice(-40);
      if (now.toLowerCase() !== impl.toLowerCase()) virtualsWhy = 'Virtuals has upgraded its contracts since RektBull checked them, so budgets don\'t trade Virtuals coins until the new code is reviewed';
    }
    return { ok: true, feeBps: Number(feeBps), feeWallet: String(feeWallet).toLowerCase(), virtualsWhy };
  });
}

/** The configuration for a chain, checked; throws a refusal saying why when budgets can't be used there. */
async function ready(chain) {
  const cfg = config();
  if (cfg.off) throw refuse(cfg.off, 503);
  if (!CHAINS[chain]) throw refuse('chain must be bsc or base.', 400);
  if (!cfg.contracts[chain]) throw refuse(`Budgets on ${CHAINS[chain].label} aren't open yet.`, 503);
  const check = await contractCheck(chain, cfg.contracts[chain]);
  if (!check.ok) throw refuse(check.why, 503);
  return { ...cfg, contract: cfg.contracts[chain], check };
}

/**
 * Where a coin trades for a budget: { venue, quote, pad, symbol } (the contract's venue and the quote asset it trades
 * in), or { none: why }. BNB Chain: a four.meme coin priced in BNB, on its curve or graduated to PancakeSwap. Base: a
 * Virtuals (BondingV5) coin on its curve or graduated to Uniswap (in VIRTUAL), or a Clanker coin (in WETH).
 */
async function marketOf(chain, token, check = null) {
  const pad = await lp().identify(chain, token).catch(err => ({ error: err.message }));
  if (pad.error) return { none: `its launchpad couldn't be read (${pad.error})` };
  const q = quotesOf(chain);
  if (chain === 'bsc') {
    if (pad.launchpad !== 'fourmeme') return { none: 'it isn\'t a four.meme coin' };
    if (pad.quote !== 'bnb') return { none: 'it\'s a four.meme coin priced in something other than BNB' };
    return { venue: pad.state === 'curve' ? tx.VENUE.fourmeme_curve : tx.VENUE.v2, quote: q[0], pad };
  }
  if (pad.launchpad === 'clanker') return { venue: tx.VENUE.clanker_v4, quote: q[0], pad };
  if (pad.launchpad === 'virtuals') {
    if (pad.version !== 5) return { none: 'it\'s on Virtuals\' old curve, which budgets don\'t trade' };
    if (check?.virtualsWhy) return { none: check.virtualsWhy };
    if (pad.state === 'curve') {
      const anti = pad.curve?.anti_sniper;
      if (anti?.ends_at || anti?.starts_at) return { none: `Virtuals' anti-sniper tax is ${anti.ends_at ? `running on it until ${anti.ends_at}` : `about to start (${anti.starts_at})`}` };
      return { venue: tx.VENUE.virtuals_curve, quote: q[1], pad };
    }
    if (pad.state === 'graduated') return { venue: tx.VENUE.v2, quote: q[1], pad };
    return { none: `it isn't trading on Virtuals (${pad.state})` };
  }
  return { none: 'budgets on Base buy only Clanker and Virtuals coins' };
}

/** What a buy would deliver to the hold now, from the contract itself: the buy simulated as the executor (buy returns it). */
async function simulateBuy(chain, contract, from, id, token, venue, amount) {
  try {
    const raw = await provider(chain).call({ from, to: contract, data: tx.buyData(id, token, venue, amount, 1n) });
    return { delivered: BigInt(B.decodeFunctionResult('buy', raw)[0]) };
  } catch (err) {
    const e = tx.budgetError(tx.revertData(err));
    return { error: e ? e.name : (err.shortMessage || err.message || String(err)).slice(0, 200) };
  }
}

/**
 * What a sale would bring the user now, from the contract itself: the sale simulated with an impossible minimum, as
 * the executor (no venue is given a minimum on a sale, so the contract's own check is what stops it). { delivered,
 * floor? } (BelowMinimum or BelowFloor carry it), or { error } with the contract's refusal.
 */
async function simulate(chain, contract, from, data) {
  try {
    await provider(chain).call({ from, to: contract, data });
    return { error: 'the simulation didn\'t stop at its impossible minimum' };
  } catch (err) {
    const e = tx.budgetError(tx.revertData(err));
    if (e?.name === 'BelowMinimum') return { delivered: BigInt(e.args[0]) };
    if (e?.name === 'BelowFloor') return { delivered: BigInt(e.args[0]), floor: BigInt(e.args[1]) };
    return { error: e ? e.name : (err.shortMessage || err.message || String(err)).slice(0, 200) };
  }
}

/* ── The executor ── */

let testExecutor = null;
/** RektBull's budget executor on a chain: { address, signer }, its key in KMS, and the address users' budgets name. */
async function executor(chain) {
  if (testExecutor) return testExecutor(chain, provider(chain));
  if (!env.kmsMemeBudgetExecutorKeyVersion) throw new Error('no executor key configured (KMS_MEME_BUDGET_EXECUTOR_KEY_VERSION)');
  const { KmsSigner } = require('./kmsSigner');
  const signer = new KmsSigner({ keyVersion: env.kmsMemeBudgetExecutorKeyVersion }, provider(chain));
  const address = (await signer.getAddress()).toLowerCase();
  if (address !== env.memeBudgetsExecutor) throw new Error(`the budget executor key is ${address}, but MEME_BUDGETS_EXECUTOR says ${env.memeBudgetsExecutor}: users' budgets name the latter`);
  return { address, signer };
}

/** Runs fn holding the sender's lock (waiting up to about 3 seconds for it); null when another sender keeps it. */
async function withSender(fn) {
  const client = await db.getPool().connect();
  try {
    let got = false;
    for (let i = 0; i < 12 && !got; i++) {
      ({ rows: [{ ok: got }] } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID]));
      if (!got) await new Promise(r => setTimeout(r, 250));
    }
    if (!got) return null;
    try { return await fn(); } finally { await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]); }
  } finally { client.release(); }
}

async function nextNonce(chain, address, p) {
  const pending = Number(await p.getTransactionCount(address, 'pending'));
  // The DEX budgets (dexBudgets.js) send with the same key, under the same lock: their nonces count too. Only this
  // account's own (privateSend.signedBy): a previous executor's still followed would put this one's next above a gap.
  const { rows } = await db.query(
    `SELECT nonce, raw_tx FROM meme_budget_trades WHERE chain = $1 AND state = 'sent' AND (sent_via = 'private' OR public_at IS NOT NULL) AND nonce IS NOT NULL
       UNION ALL SELECT nonce, raw_tx FROM dex_budget_trades WHERE chain = $1 AND state = 'sent' AND (sent_via = 'private' OR public_at IS NOT NULL) AND nonce IS NOT NULL`, [chain]);
  // Those sent privately (and their no-ops) and those sent the usual way (public_at, set just before the send): the
  // node's pending count misses one held behind a gap (queued, not yet executable). One recorded but never broadcast
  // (its sender stopped first) leaves its nonce free for the next.
  return Math.max(pending, ...rows.filter(r => privateSend.signedBy(r.raw_tx, address)).map(r => Number(r.nonce) + 1));
}

/**
 * Signs and sends one call to the contract, recorded before it's broadcast (the caller holds the sender's lock).
 * BNB Chain: to the privacy RPCs first, then the usual way if every one refuses. Returns the hash, or null for a copy
 * past its deadline once signed (record.notAfter), neither recorded nor sent.
 */
async function send(chain, contract, exec, data, record) {
  const p = provider(chain);
  const relays = privateSend.relays(chain);
  // Counted from what's recorded too, whether or not this chain's trades go to the relays now: one sent privately
  // before (or its no-op) may still be out at a nonce the node's own pending count can't see.
  const nonce = await nextNonce(chain, exec.address, p);
  const t = await exec.signer.populateTransaction({ to: contract, data, value: 0n, nonce });
  t.gasLimit = (BigInt(t.gasLimit) * 13n) / 10n;
  const fee = await p.getFeeData();
  // Never above the chain's ceiling per gas, whatever the RPC suggests (trade service second audit, TS-5).
  await privateSend.capTradeFee(chain, t, fee, `a budget ${record.side}`);
  const gasCost = t.gasLimit * (t.maxFeePerGas ?? t.gasPrice ?? fee.maxFeePerGas ?? fee.gasPrice ?? 0n);
  if ((await p.getBalance(exec.address)) < gasCost) {
    logger.error('meme budgets: the executor is out of gas money', { chain, executor: exec.address });
    throw new Error(`RektBull's executor hasn't enough ${CHAINS[chain].native} for the network fee`);
  }
  const unsigned = ethers.Transaction.from({ ...t, from: undefined });
  await require('./signers').logSignature(exec.address, unsigned.unsignedHash, `meme_budget:${record.side}:${record.budget_id}`);
  const raw = await exec.signer.signTransaction(t);
  const hash = ethers.keccak256(raw);
  // Recorded with its position in one transaction, which commits only while a copy's deadline (record.notAfter) still
  // holds, checked last, once signed and written: past it, rolled back, so nothing is recorded (its position neither)
  // nor sent (its nonce is still free: nextNonce counts only what was recorded and the node's own pending count). The
  // check comes just before the commit, so a commit that ends after the deadline still stands, and its buy is sent a
  // moment late (within its least out).
  const late = new Error('past its deadline');
  let positionId = null;
  const recorded = await db.tx(async c => {
    positionId = record.openPosition ? await record.openPosition(c) : (record.position_id || null);
    await c.query(
      `INSERT INTO meme_budget_trades (budget_id, position_id, chain, side, token, venue, amount_in, min_out, reason, tx_hash, nonce, raw_tx, sent_via, not_after)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::timestamptz)`,
      [record.budget_id, positionId, chain, record.side, record.token, record.venue, record.amount_in.toString(), record.min_out.toString(), record.reason || null, hash, Number(t.nonce), raw, relays.length ? 'private' : 'public', record.notAfter ?? null]);
    if (record.notAfter != null && (await c.query('SELECT clock_timestamp() > $1::timestamptz AS late', [record.notAfter])).rows[0].late) throw late;
    return true;
  }).catch(err => { if (err === late) return false; throw err; });
  if (!recorded) return null;
  let unsure = false;
  if (relays.length) {
    const sent = await privateSend.sendEvm(chain, raw);
    unsure = sent.unsure;
    if (sent.accepted.length) { await db.query('UPDATE meme_budget_trades SET relays = $2 WHERE tx_hash = $1', [hash, JSON.stringify(sent.accepted)]); return hash; }
    // Every relay refused it (or didn't answer): sent publicly, its first send that can land, but not a buy under
    // RektBull's emergency stop (read again now, after the wait on the relays) or past a copy's deadline. Such a buy,
    // if every relay plainly refused it, is marked failed (its nonce is free again: nextNonce counts only trades still
    // sent, and none was signed after it under the lock) and its position read back from the chain; not if
    // confirmTrades has already sent it publicly or put a no-op at its nonce (that no-op may still land). One a relay
    // didn't answer plainly about may be held there: kept as sent (its nonce kept), not sent publicly, and
    // confirmTrades puts a no-op at its nonce after the grace period.
    const held = record.side === 'buy' && ((await pastDeadline(record.notAfter)) ? 'its deadline had passed' : (await require('../admin/stops').isStopped('auto_trading')) ? 'RektBull\'s emergency stop is on' : null);
    if (held) {
      if (sent.unsure) return hash;
      const marked = await db.query(`UPDATE meme_budget_trades SET state = 'failed', error = $2 WHERE tx_hash = $1 AND state = 'sent' AND public_at IS NULL AND noop_tx IS NULL`, [hash, `not sent: every private relay refused it, and ${held}`]);
      if (!marked.rowCount) return hash;
      if (positionId) await syncPosition(positionId).catch(err => logger.warn('meme budgets: a position wasn\'t read back', { position: positionId, error: err.message }));
      return null;
    }
    // Marked due a retry until the outcome is recorded, as confirmTrades does, so one cut short is sent again. Not sent
    // at all if confirmTrades has meanwhile decided a no-op in its place (it may be out): that decision stands.
    if (!(await db.query(`UPDATE meme_budget_trades SET public_at = now(), public_retry = true WHERE tx_hash = $1 AND state = 'sent' AND noop_tx IS NULL AND NOT noop_due`, [hash])).rowCount) return hash;
  } else {
    // Marked as sent the usual way just before it is, so nextNonce keeps its nonce while the node holds it behind a gap,
    // and due a retry until the outcome is recorded, so one cut short (the worker stopped before the send) is sent by
    // confirmTrades rather than left a gap that later trades wait behind.
    await db.query(`UPDATE meme_budget_trades SET public_at = now(), public_retry = true WHERE tx_hash = $1`, [hash]);
  }
  const done = () => db.query('UPDATE meme_budget_trades SET public_retry = false WHERE tx_hash = $1', [hash]);
  // The send's own error only: what's recorded after it is written outside, so a failed write can't be taken for a refusal.
  let err = null;
  try { await p.broadcastTransaction(raw); } catch (e) { err = e; }
  if (!err) { await done(); return hash; }
  const m = err.shortMessage || err.message || String(err);
  // Not failed when it's already out: the node has it, or its nonce is used (most likely by this very transaction).
  // It stays sent, so the confirmation worker follows it and nextNonce keeps its nonce.
  if (alreadyOut(err)) { await done(); logger.warn('meme budgets: the public send erred, kept as sent', { tx: hash, error: m.slice(0, 200) }); return hash; }
  // The RPC couldn't be reached: a relay or the node may have it. Kept as sent (public_retry still set), and sent the
  // usual way again by confirmTrades while it's under 30 minutes old.
  if (privateSend.unreachable(err)) { logger.warn('meme budgets: the usual way couldn\'t be reached after the relays; trying again', { tx: hash, error: m.slice(0, 200) }); return hash; }
  // Refused, after a relay that didn't answer plainly: that relay may still hold it, so its nonce may still be used. Kept
  // as sent, with a no-op decided in its place (noop_due), which confirmTrades signs and sends at its next pass.
  if (unsure) {
    await db.query(`UPDATE meme_budget_trades SET noop_due = true WHERE tx_hash = $1 AND state = 'sent'`, [hash]);
    await done();
    logger.warn('meme budgets: the usual way refused a trade a relay may hold; a no-op in its place', { tx: hash, error: m.slice(0, 200) });
    return hash;
  }
  // Any other refusal fails it, as before: keeping it would hold its nonce, and every later trade and exit behind it,
  // for up to 30 minutes on a transaction nothing may hold. Never while a no-op is out at its nonce (confirmTrades may
  // have put one there meanwhile): it may still land.
  await db.query(`UPDATE meme_budget_trades SET state = 'failed', error = $2 WHERE tx_hash = $1 AND state = 'sent' AND noop_tx IS NULL`, [hash, `not sent: ${m}`.slice(0, 500)]);
  await done();
  return hash;
}

/* ── The checks (the same as Solana's, each naming its source) ── */

/** A coin's checks: { passed, checks, reason, market, symbol }. One that couldn't run fails. */
async function checkCoin(chain, token, check) {
  const checks = [];
  const fail = reason => ({ passed: false, checks, reason });
  // Every read starts at once (docs/SNIPER.md, "Checked ahead of time"); they're judged in the same order as ever.
  const marketP = marketOf(chain, token, check);
  const riskP = require('../services/dueDiligence').quickCheck({ chain, token }).catch(err => ({ incomplete: err.message }));
  const launchP = require('../services/launches').forTrade({ chain, token }).catch(err => ({ risk: 'unknown', detail: `the bundle check couldn't run: ${err.message}`, flags: [] }));
  const symbolP = require('../checks/ahead').symbolOf(chain, token, () => read(chain, token, ERC20, 'symbol'));
  const market = await marketP;
  checks.push({ check: 'launchpad', ok: !market.none, detail: market.none || `${market.pad.name}'s coin, on ${tx.VENUE_NAMES[market.venue]}, in ${market.quote.symbol}`, source: market.pad?.source || 'the launchpads\' contracts onchain' });
  if (market.none) return fail(`Budgets can't buy it: ${market.none}.`);
  if (market.pad?.launchpad === 'virtuals') {
    // Virtuals' early warning: a tax above its usual 1% stops the buys (each budget's hold is checked at its own buy).
    const t = await virtuals.taxes(read, token).catch(err => ({ error: err.message }));
    const w = t.error ? [] : virtuals.warnings({ ...t });
    checks.push({ check: 'virtuals_controls', ok: !t.error && !w.length, detail: t.error ? `couldn't run: ${t.error}` : w.length ? virtuals.describe(w) : `${t.buy_tax_bps / 100}% tax on buys and ${t.sell_tax_bps / 100}% on sales, Virtuals' usual`, source: virtuals.SOURCE });
    if (t.error) return fail(`Virtuals' taxes on it couldn't be read (${t.error}).`);
    if (w.length) return fail(`Virtuals has changed its controls on it: ${virtuals.describe(w)}.`);
  }
  // Refused unless GoPlus, the explorer, the RPC's ownership read and 0x's probe all ran, as the checks service refuses
  // (trade service second audit, TS-4): this contract takes no checker's signature, so this is the only check.
  const tc = require('../services/dueDiligence').buyCheck(chain, await riskP);
  checks.push(tc.row);
  if (!tc.ok) return fail(tc.reason);
  const launch = await launchP;
  checks.push({ check: 'bundle', ok: launch.risk === 'ok', detail: launch.detail, source: 'Launch Safety (bundles and insiders)' });
  if (launch.risk !== 'ok') return fail(launch.risk === 'unknown' ? `The bundle check couldn't run (${launch.detail}).` : `The bundle check found a risk: ${(launch.flags || [])[0]?.title || launch.detail}.`);
  return { passed: true, checks, reason: null, market, symbol: await symbolP };
}

/* ── Buying ── */

/** One budget's buy of a coin, within what the contract allows it now. `m`: { token, symbol, venue, reason, copyWallet? }. */
async function buyInto(b, m, contract, exec) {
  const id = BigInt(b.budget_id);
  const chain = b.chain;
  const [ob, recent, pos, held, allowed, decimals, supply] = await Promise.all([
    read(chain, contract, B, 'budgets', [id]), read(chain, contract, B, 'recentOf', [id]), read(chain, contract, B, 'positions', [b.owner, m.token]),
    read(chain, b.quote, ERC20, 'balanceOf', [b.owner]).then(BigInt), read(chain, b.quote, ERC20, 'allowance', [b.owner, contract]).then(BigInt),
    read(chain, m.token, ERC20, 'decimals').then(Number).catch(() => 18), read(chain, m.token, ERC20, 'totalSupply').then(BigInt),
  ]);
  if (String(ob.owner).toLowerCase() !== b.owner) return { budget: b.id, skipped: 'the budget is gone (cancelled)' };
  if (BigInt(pos.budgetId) !== 0n && BigInt(pos.budgetId) !== id && BigInt(pos.amount) > 0n) return { budget: b.id, skipped: 'the user holds this coin under another budget' };
  if (isVirtuals(chain, m.venue)) {
    // Virtuals' early warning, for this user's hold: nothing is bought into a hold Virtuals' controls have reached.
    // Read now, never from the cache: what decides a buy is what the coin shows at it.
    const vw = await virtualsWarnings(chain, contract, b.owner, m.token, { fresh: true }).catch(err => ({ error: err.message }));
    if (vw.error) return { budget: b.id, skipped: `Virtuals' controls on it couldn't be read (${vw.error})` };
    if (vw.list.length) return { budget: b.id, skipped: `Virtuals has changed its controls on it: ${virtuals.describe(vw.list)}` };
  }
  const r = tx.room(ob, recent, Math.floor(Date.now() / 1000));
  let amount = r.amount;
  if (held < amount) amount = held;
  if (allowed < amount) amount = allowed;
  const q = quoteBy(chain, b.quote);
  const usd = await require('../providers/prices').usdPrice(q.priceId).catch(() => null);
  const minBuy = usd ? units(MIN_BUY_USD / usd) : 1n;
  if (amount < minBuy || amount === 0n) {
    if ((held < minBuy || allowed < minBuy) && r.amount >= minBuy) await alertBudget(b, 'no_funds', 'high', `it has no ${q.symbol} left to buy with`, `A coin passed its checks, but your budget couldn't buy it: the ${q.symbol} it spends is gone from your wallet or its approval was revoked. Cancel the budget on the Launches page, or open a new one.`);
    return { budget: b.id, skipped: r.amount < minBuy ? 'the budget has no room left now' : `no ${q.symbol} approved` };
  }
  // What it would deliver, from the contract itself; then the ceiling, checked again by the contract on what's paid.
  const sim = await simulateBuy(chain, contract, exec.address, id, m.token, m.venue, amount);
  if (sim.delivered === undefined) return { budget: b.id, skipped: `the contract refuses it: ${sim.error}` };
  if (amount * supply > BigInt(ob.maxMcap) * sim.delivered) return { budget: b.id, skipped: 'its market cap is above the budget\'s ceiling' };
  const minOut = sim.delivered * BigInt(10_000 - env.sniperSlippageBps) / 10_000n;
  // A copy's deadline, once everything for this buy is ready: past it, this buy and the rest aren't made.
  if (await pastDeadline(m.notAfter)) return { budget: b.id, skipped: PAST_DEADLINE, late: true };
  // Its position, opened (or reopened) only once the buy is signed and still in time (send() calls this).
  // A sale by the wallet it copies, in the copied buy's block or later (while this one was prepared, say, before the
  // position was there to take it), is kept: the position opens, or stays, with it requested. An open position's request
  // from an earlier sale is dropped only if that same wallet bought again (another wallet's sale stays requested). One
  // recorded while this commits: soldWhileRecorded, and missedSales on every pass after.
  let positionId = null;
  const openPosition = async (q = db) => (positionId = (await q.query(
    `INSERT INTO meme_budget_positions (budget_id, account_id, chain, owner, token, symbol, decimals, venue, quote, copy_wallet, sell_requested, copied_tx, copied_block)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN ${SOLD_SINCE_SQL('$3', '$10', '$5', '$12::text')} THEN $11::text END, $12::text, ${BUY_BLOCK_SQL('$3', '$10', '$5', '$12::text')})
     ON CONFLICT (chain, owner, token) DO UPDATE SET budget_id = EXCLUDED.budget_id, venue = EXCLUDED.venue, copy_wallet = EXCLUDED.copy_wallet, copied_tx = EXCLUDED.copied_tx, copied_block = EXCLUDED.copied_block, quote = EXCLUDED.quote,
       state = 'open', opened_at = CASE WHEN meme_budget_positions.state = 'open' THEN meme_budget_positions.opened_at ELSE now() END,
       cost = CASE WHEN meme_budget_positions.state = 'open' THEN meme_budget_positions.cost ELSE 0 END,
       amount = CASE WHEN meme_budget_positions.state = 'open' THEN meme_budget_positions.amount ELSE 0 END,
       exit_reason = NULL, last_error = NULL, closed_at = NULL,
       sell_requested = CASE WHEN EXCLUDED.sell_requested IS NOT NULL OR meme_budget_positions.state <> 'open'
         OR meme_budget_positions.copy_wallet IS NOT DISTINCT FROM EXCLUDED.copy_wallet THEN EXCLUDED.sell_requested ELSE meme_budget_positions.sell_requested END,
       next_attempt_at = CASE WHEN EXCLUDED.sell_requested IS NULL THEN meme_budget_positions.next_attempt_at END RETURNING id`,
    [b.id, b.account_id, chain, b.owner, m.token, m.symbol || null, decimals, m.venue, b.quote, m.copyWallet || null,
      `the wallet it copied (${short(m.copyWallet || '')}) sold`, m.copiedTx || null])).rows[0].id);
  const hash = await send(chain, contract, exec, tx.buyData(id, m.token, m.venue, amount, minOut > 0n ? minOut : 1n),
    { budget_id: b.id, openPosition, side: 'buy', token: m.token, venue: m.venue, amount_in: amount, min_out: minOut, reason: m.reason, notAfter: m.notAfter });
  // Past the deadline once signed: neither its position nor the trade recorded, nor sent. (Or recorded, and past it once
  // every private relay refused it: marked failed, not sent.)
  if (hash === null) return { budget: b.id, skipped: PAST_DEADLINE, late: true };
  await soldWhileRecorded(positionId, m.copiedTx).catch(err => logger.warn('meme budgets: a sale during the copy wasn\'t checked', { chain, token: m.token, error: err.message }));
  return { budget: b.id, sent: true, hash, amount: amount.toString() };
}

/** The open budgets of a kind on a chain that trade in `quote` (and, for copies, follow `wallet` with copying on). */
async function budgetsFor(chain, kind, quote, wallet = null) {
  const cfg = config();
  const { rows } = wallet
    ? await db.query(
      `SELECT b.* FROM followed_wallets f JOIN meme_budgets b ON b.account_id = f.account_id AND b.kind = 'copy' AND b.state = 'open' AND b.valid_until > now()
        WHERE f.address = $1 AND f.auto_copy AND b.chain = $2 AND b.quote = $3 AND b.contract = $4 ORDER BY b.confirmed_at LIMIT $5`, [wallet, chain, quote, cfg.contracts[chain], BUYS_PER_SIGNAL])
    : await db.query(`SELECT * FROM meme_budgets WHERE chain = $1 AND kind = $2 AND quote = $3 AND contract = $4 AND state = 'open' AND valid_until > now() ORDER BY confirmed_at LIMIT $5`,
      [chain, kind, quote, cfg.contracts[chain], BUYS_PER_SIGNAL]);
  return rows;
}

/** Buys `m` for each of these budgets, one transaction at a time under the sender's lock. */
async function buyFor(chain, budgets, m, cfg) {
  if (!budgets.length) return [];
  const exec = await executor(chain);
  if (exec.address !== cfg.executor) throw new Error('the executor key isn\'t the one budgets name');
  const out = await withSender(async () => {
    const results = [];
    for (const b of budgets) {
      // A copy, again before each budget's buy: the wallet may have sold while the sender's lock was awaited or earlier
      // buys sent. (A graduation snipe copies no one.)
      if (m.copiedTx && await soldSince(chain, m.copyWallet, m.token, m.copiedTx)) { results.push({ budget: b.id, skipped: SOLD_SINCE }); break; }
      results.push(await buyInto(b, m, cfg.contracts[chain], exec).catch(err => {
        logger.error('meme budgets: a buy failed', { budget: b.id, token: m.token, error: err.message });
        // A provider limit refuses a read before its call is made, so nothing of this buy went out (fireClaimed retries).
        return { budget: b.id, error: err.message, ...(err.isProviderLimit ? { limited: true } : {}) };
      }));
      if (results.at(-1).late) break;
    }
    return results;
  });
  return out || [{ skipped: 'another sender held the lock: the next pass buys', busy: true }];
}

/* ── The graduation sniper ── */

const anySnipe = chain => cached(`meme:budgets:any-snipe:${chain}`, 60, async () => (await db.query(`SELECT 1 FROM meme_budgets WHERE chain = $1 AND kind = 'snipe' AND state = 'open' AND valid_until > now() LIMIT 1`, [chain])).rows.length > 0);

/** The Launches feed's columns (read every 10 seconds for everyone): coins close to graduating become candidates; graduations are recorded. */
async function watchGraduations(chain) {
  if (!(await anySnipe(chain))) return { candidates: 0, graduated: 0 };
  const live = await require('../services/liveLaunches').live({ chain });
  let candidates = 0; let graduated = 0;
  for (const i of live.columns.graduating.items || []) {
    if (!i.tradable || Number(i.progress_pct) < env.sniperCheckAtPct) continue;
    const { rowCount } = await db.query(`INSERT INTO meme_snipe_candidates (chain, token, symbol, launchpad, progress_pct) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (chain, token) DO UPDATE SET progress_pct = EXCLUDED.progress_pct`,
      [chain, String(i.token).toLowerCase(), i.symbol || null, i.launchpad, i.progress_pct]);
    candidates += rowCount;
  }
  for (const i of live.columns.graduated.items || []) {
    const { rowCount } = await db.query(`UPDATE meme_snipe_candidates SET graduated_at = now() WHERE chain = $1 AND token = $2 AND graduated_at IS NULL`, [chain, String(i.token).toLowerCase()]);
    graduated += rowCount;
  }
  return { candidates, graduated };
}

/** Pending candidates checked, within SNIPER_MAX_CHECKS_PER_HOUR (shared by both chains). */
async function runChecks(cfg) {
  const { rows: [{ n }] } = await db.query(`SELECT count(*)::int AS n FROM meme_snipe_candidates WHERE checked_at > now() - interval '1 hour'`);
  const room = Math.max(0, env.sniperMaxChecksPerHour - n);
  if (!room) return 0;
  await db.query(`DELETE FROM meme_snipe_candidates WHERE state = 'pending' AND created_at < now() - interval '1 day'`);
  const { rows } = await db.query(`SELECT chain, token FROM meme_snipe_candidates WHERE state = 'pending' AND graduated_at IS NULL ORDER BY created_at DESC LIMIT $1`, [Math.min(room, 5)]);
  for (const c of rows) {
    if (!cfg.contracts[c.chain]) continue;
    const check = await contractCheck(c.chain, cfg.contracts[c.chain]);
    let r;
    try { r = await checkCoin(c.chain, c.token, check); } catch (err) { r = { passed: false, checks: [], reason: `The checks failed: ${err.message}` }; }
    await db.query(`UPDATE meme_snipe_candidates SET state = $3, checks = $4, reason = $5, symbol = COALESCE($6, symbol), checked_at = now() WHERE chain = $1 AND token = $2`,
      [c.chain, c.token, r.passed ? 'passed' : 'failed', JSON.stringify(r.checks), r.reason, r.symbol || null]);
  }
  return rows.length;
}

/** At graduation: the pool and the insiders checked again, the market cap read, then each open snipe budget buys. */
async function fire(chain, token) {
  const cfg = config();
  if (cfg.off || !cfg.contracts[chain]) return { skipped: cfg.off || 'not open on this chain' };
  const { rows: [c] } = await db.query(
    `UPDATE meme_snipe_candidates SET fired_at = now() WHERE chain = $1 AND token = $2 AND state = 'passed' AND graduated_at IS NOT NULL AND fired_at IS NULL RETURNING *`, [chain, token]);
  if (!c) return { skipped: 'not a passed candidate that graduated, or already taken' };
  let buying = false;
  try {
    return await fireClaimed(chain, token, c, cfg, () => { buying = true; });
  } catch (err) {
    // A read refused or failed before any buy was tried (a provider's limit, a node down): the graduation is taken
    // again at the next pass, not lost (its checks' freshness ends it in time).
    if (!buying) await db.query(`UPDATE meme_snipe_candidates SET fired_at = NULL WHERE chain = $1 AND token = $2 AND state = 'passed'`, [chain, token]);
    throw err;
  }
}
async function fireClaimed(chain, token, c, cfg, buyingNow) {
  const skip = async (reason, recheck = null) => {
    await db.query(`UPDATE meme_snipe_candidates SET state = 'skipped', reason = $3, recheck = $4 WHERE chain = $1 AND token = $2`, [chain, token, reason, recheck ? JSON.stringify(recheck) : null]);
    return { skipped: reason };
  };
  if (Date.now() - new Date(c.checked_at).getTime() > env.sniperFreshMinutes * 60_000) return skip(`Its checks are older than ${env.sniperFreshMinutes} minutes.`);
  if (await require('../admin/stops').isStopped('auto_trading')) return skip('Automatic trading is stopped (RektBull\'s emergency stop).');
  if (await require('../admin/services').isPaused('sniper')) return skip('The sniper is paused by RektBull.');
  const check = await contractCheck(chain, cfg.contracts[chain]);
  const market = await marketOf(chain, token, check);
  const recheck = { checks: [] };
  if (market.none || market.venue !== tx.VENUE.v2) return skip(`It isn't trading in its graduated pool yet${market.none ? ` (${market.none})` : ''}.`, recheck);
  // The pool PancakeSwap's or Uniswap's v2 factory records, read now: its liquidity, and the price (the market cap).
  const factory = params.PARAMS[chain].v2Factory;
  const V2 = new ethers.Interface(['function getPair(address, address) view returns (address)', 'function getReserves() view returns (uint112, uint112, uint32)', 'function token0() view returns (address)']);
  const pair = String(await read(chain, factory, V2, 'getPair', [token, market.quote.address])).toLowerCase();
  if (pair === ZERO) return skip('Its v2 pool isn\'t there.', recheck);
  const [[r0, r1], t0, supply] = await Promise.all([read(chain, pair, V2, 'getReserves'), read(chain, pair, V2, 'token0'), read(chain, token, ERC20, 'totalSupply').then(BigInt)]);
  const coinIs0 = String(t0).toLowerCase() === token;
  const [coinRes, quoteRes] = coinIs0 ? [BigInt(r0), BigInt(r1)] : [BigInt(r1), BigInt(r0)];
  const usd = await require('../providers/prices').usdPrice(market.quote.priceId).catch(() => null);
  const poolUsd = usd ? whole(quoteRes) * usd : null;
  recheck.checks.push({ check: 'liquidity', ok: poolUsd !== null && poolUsd >= env.sniperMinPoolUsd, detail: poolUsd === null ? `${market.quote.symbol}'s price couldn't be read` : `$${Math.round(poolUsd).toLocaleString('en-US')} of ${market.quote.symbol} in the pool (at least $${env.sniperMinPoolUsd.toLocaleString('en-US')})`, source: `${CHAINS[chain].label} RPC (the v2 pool) and ${market.quote.symbol}'s price` });
  if (poolUsd === null || poolUsd < env.sniperMinPoolUsd) return skip(poolUsd === null ? `${market.quote.symbol}'s price couldn't be read to value the pool.` : `Its pool holds $${Math.round(poolUsd)}, under $${env.sniperMinPoolUsd}.`, recheck);
  const { rows: [{ n }] } = await db.query(`SELECT count(*)::int AS n FROM meme_insider_sells WHERE chain = $1 AND token = $2 AND seen_at > $3`, [chain, token, c.checked_at]);
  recheck.checks.push({ check: 'insiders', ok: !n, detail: n ? `${n} sale${n > 1 ? 's' : ''} by launch-bundle wallets streamed since the check` : 'no launch-bundle wallet sold since the check', source: 'Meme Watch (the chain\'s WebSocket)' });
  if (n) return skip('Launch-bundle wallets sold since the coin was checked.', recheck);
  const mcap = coinRes > 0n ? quoteRes * supply / coinRes : 0n;
  recheck.mcap = whole(mcap);
  await db.query(`UPDATE meme_snipe_candidates SET recheck = $3, mcap_at_graduation = $4 WHERE chain = $1 AND token = $2`, [chain, token, JSON.stringify(recheck), mcap.toString()]);
  const budgets = await budgetsFor(chain, 'snipe', market.quote.address);
  buyingNow();
  const results = await buyFor(chain, budgets, { token, symbol: c.symbol, venue: tx.VENUE.v2, reason: 'graduation' }, cfg);
  const sent = results.filter(x => x.sent).length;
  if (results.length === 1 && results[0].busy) {
    // Another pass held the sender: this graduation is taken again at the next pass, not lost.
    await db.query(`UPDATE meme_snipe_candidates SET fired_at = NULL WHERE chain = $1 AND token = $2 AND state = 'passed'`, [chain, token]);
    return { sent: 0, results };
  }
  // "Bought at graduation" only if a buy was sent: a graduation every budget skipped (Virtuals' controls on the user's
  // hold, a budget without room) is shown as skipped. The public feed says only that: each budget's own reason (what
  // its owner holds, its approval) is its owner's, kept in the log.
  if (!sent) {
    // A budget's read refused by a provider limit (its own reason is the provider's, not the budget's): with no buy of it
    // recorded, the graduation is taken again at the next pass, not lost. Its checks' freshness ends that in time.
    if (results.some(x => x.limited) && !(await db.query(`SELECT 1 FROM meme_budget_trades WHERE chain = $1 AND token = $2 AND side = 'buy' AND reason = 'graduation'`, [chain, token])).rowCount) {
      logger.warn('meme budgets: a graduation\'s buys were refused by a provider limit; taken again next pass', { chain, token });
      await db.query(`UPDATE meme_snipe_candidates SET fired_at = NULL WHERE chain = $1 AND token = $2 AND state = 'passed'`, [chain, token]);
      return { sent: 0, results };
    }
    if (results.length) logger.info('meme budgets: a graduation no budget bought', { chain, token, reasons: results.map(x => x.skipped || x.error).filter(Boolean) });
    await skip(results.length ? 'No budget bought it.' : 'No budget was open for it.', recheck);
    return { sent: 0, results };
  }
  await db.query(`UPDATE meme_snipe_candidates SET state = 'sniped' WHERE chain = $1 AND token = $2`, [chain, token]);
  return { sent, results };
}

/* ── Copy buys ── */

/** The Wallet Tracker: a followed wallet bought `token` on BNB Chain or Base. A signal when someone copies it. Never throws. */
// notAfter (seconds since 1970): the buy's own deadline (its block's time plus the tracker's MAX_BEHIND_S). The signal
// is created only if the database's clock is still before it when the row is written.
async function onFollowedBuy(chain, wallet, token, txHash, { notAfter = null } = {}) {
  if (!env.memeBudgetsEnabled || !env.databaseUrl || !CHAINS[chain]) return null;
  try {
    const { rows: [any] } = await db.query(
      `SELECT 1 FROM followed_wallets f JOIN meme_budgets b ON b.account_id = f.account_id AND b.kind = 'copy' AND b.state = 'open' AND b.valid_until > now() AND b.chain = $2
        WHERE f.address = $1 AND f.auto_copy LIMIT 1`, [wallet, chain]);
    if (!any) return null;
    const { rows: [sg] } = await db.query(
      `INSERT INTO meme_copy_signals (chain, wallet, token, tx_hash, not_after)
       SELECT $1::text, $2::text, $3::text, $4::text, to_timestamp($5::float8)
        WHERE $5::float8 IS NULL OR extract(epoch FROM clock_timestamp()) <= $5::float8
       ON CONFLICT (chain, tx_hash, token) DO NOTHING RETURNING id`, [chain, wallet, token, txHash, notAfter]);
    if (sg) await db.query('SELECT pg_notify($1, $2)', [COPY_CHANNEL, String(sg.id)]);
    return sg ? Number(sg.id) : null;
  } catch (err) {
    logger.warn('meme budgets: a followed wallet\'s buy wasn\'t taken', { chain, wallet, token, error: err.message });
    return null;
  }
}

/** A followed wallet sold `token`: the positions that copied its buy sell now (by their floor, like every sale). */
async function copySellSignal(chain, wallet, token) {
  if (!env.databaseUrl) return 0;
  const { rowCount } = await db.query(
    `UPDATE meme_budget_positions SET sell_requested = $4, next_attempt_at = NULL WHERE chain = $1 AND copy_wallet = $2 AND token = $3 AND state = 'open' AND sell_requested IS NULL`,
    [chain, wallet, token, `the wallet it copied (${short(wallet)}) sold`]);
  if (rowCount) await db.query('SELECT pg_notify($1, $2)', [EXIT_CHANNEL, token]).catch(() => {});
  return rowCount;
}

/** One copy signal: the coin checked, then bought for every follower copying this wallet with an open copy budget in its quote. */
async function fireCopy(id) {
  const cfg = config();
  if (cfg.off) return { skipped: cfg.off };
  const { rows: [sg] } = await db.query(`UPDATE meme_copy_signals SET fired_at = now() WHERE id = $1 AND state = 'pending' AND fired_at IS NULL RETURNING *, clock_timestamp() > not_after AS late`, [id]);
  if (!sg) return { skipped: 'not a pending signal, or already taken' };
  const skip = async (reason, checks = null) => {
    await db.query(`UPDATE meme_copy_signals SET state = 'skipped', reason = $2, checks = $3 WHERE id = $1`, [id, reason, checks ? JSON.stringify(checks) : null]);
    return { skipped: reason };
  };
  if (!cfg.contracts[sg.chain]) return skip(`Budgets aren't open on ${CHAINS[sg.chain]?.label || sg.chain}.`);
  if (Date.now() - new Date(sg.created_at).getTime() > COPY_MAX_AGE_S * 1000) return skip(`It was over ${COPY_MAX_AGE_S / 60} minutes old: a late copy isn't a copy.`);
  if (sg.late) return skip(PAST_DEADLINE);
  if (await require('../admin/stops').isStopped('auto_trading')) return skip('Automatic trading is stopped (RektBull\'s emergency stop).');
  if (await require('../admin/services').isPaused('sniper')) return skip('Automatic buys are paused by RektBull.');
  const check = await contractCheck(sg.chain, cfg.contracts[sg.chain]);
  if (!check.ok) return skip(check.why);
  const r = await checkCoin(sg.chain, sg.token, check);
  if (!r.passed) return skip(r.reason, r.checks);
  const budgets = await budgetsFor(sg.chain, 'copy', r.market.quote.address, sg.wallet);
  if (!budgets.length) return skip(`No copy budget in ${r.market.quote.symbol} follows this wallet.`, r.checks);
  if (await pastDeadline(sg.not_after)) return skip(PAST_DEADLINE, r.checks);
  if (await soldSince(sg.chain, sg.wallet, sg.token, sg.tx_hash)) return skip(SOLD_SINCE, r.checks);
  const results = await buyFor(sg.chain, budgets, { token: sg.token, symbol: r.symbol, venue: r.market.venue, reason: 'copy', copyWallet: sg.wallet, copiedTx: sg.tx_hash, notAfter: sg.not_after }, cfg);
  const sent = results.filter(x => x.sent).length;
  await db.query(`UPDATE meme_copy_signals SET state = $2, checks = $3, reason = $4 WHERE id = $1`, [id, sent ? 'bought' : 'skipped', JSON.stringify(r.checks), sent ? null : (results[0]?.skipped || results[0]?.error || 'no budget could buy it')]);
  return { sent, results };
}

/* ── Exits ── */

/** Why to sell now, or null: the copied wallet sold, take-profit, stop-loss, time limit, or Meme Watch seeing insiders sell. */
async function exitReason(p, valueNet) {
  const cost = BigInt(p.cost);
  if (cost <= 0n) return null;
  if (p.sell_requested) return { reason: 'copy_sell', text: p.sell_requested };
  if (valueNet * 100n >= cost * BigInt(Math.round(Number(p.take_profit_x) * 100))) return { reason: 'take_profit', text: `its value reached ${Number(p.take_profit_x)}× what it cost` };
  const rulePct = p.max_loss_bps / 100;
  const stopPct = p.stop_loss_pct !== null && p.stop_loss_pct !== undefined ? Math.min(Number(p.stop_loss_pct), rulePct) : (rulePct >= 100 ? DEFAULTS.max_loss_pct : Math.max(1, rulePct - STOP_MARGIN_PCT));
  if (valueNet * 10000n <= cost * BigInt(Math.round((100 - stopPct) * 100))) return { reason: 'stop_loss', text: `its value fell ${stopPct}% below what it cost` };
  if (p.max_hold_hours && Date.now() - new Date(p.opened_at).getTime() > Number(p.max_hold_hours) * 3600_000) return { reason: 'time', text: `it was held ${Number(p.max_hold_hours)} hours` };
  const { rows: [{ n }] } = await db.query(`SELECT count(*)::int AS n FROM meme_insider_sells WHERE chain = $1 AND token = $2 AND seen_at > $3`, [p.chain, p.token, p.opened_at]);
  if (n) return { reason: 'meme_watch', text: 'Meme Watch saw its launch-bundle wallets sell' };
  return null;
}

/** Open positions valued from the contract (a simulated sale) and sold when their exit settings say so. Never blocked by a pause. */
async function exits(cfg) {
  const { rows } = await db.query(
    `SELECT p.*, b.take_profit_x, b.max_hold_hours, b.stop_loss_pct, b.max_loss_bps, b.contract FROM meme_budget_positions p JOIN meme_budgets b ON b.id = p.budget_id
      WHERE p.state = 'open' AND CAST(p.amount AS NUMERIC) > 0 AND (p.next_attempt_at IS NULL OR p.next_attempt_at <= now())
        AND NOT EXISTS (SELECT 1 FROM meme_budget_trades t WHERE t.position_id = p.id AND t.state = 'sent')
        AND b.contract = ($2::jsonb ->> p.chain)
      ORDER BY p.opened_at LIMIT $1`, [EXITS_PER_TICK, JSON.stringify(cfg.contracts)]); // only this deployment's: others can't fill the batch
  if (!rows.length) return 0;
  let sold = 0;
  const execs = new Map();
  const execOf = async chain => {
    if (!execs.has(chain)) {
      const e = await executor(chain);
      if (e.address !== cfg.executor) throw new Error('the executor key isn\'t the one budgets name');
      execs.set(chain, e);
    }
    return execs.get(chain);
  };
  for (const p of rows) {
    try {
      if (cfg.contracts[p.chain] !== p.contract) continue;
      const check = await contractCheck(p.chain, p.contract);
      if (!check.ok) continue;
      const market = await marketOf(p.chain, p.token, check);
      if (market.none) { await db.query(`UPDATE meme_budget_positions SET last_error = $2, next_attempt_at = now() + interval '5 minutes' WHERE id = $1`, [p.id, `it can't be sold by the budget now: ${market.none}`]); continue; }
      if (market.venue !== p.venue) await db.query('UPDATE meme_budget_positions SET venue = $2 WHERE id = $1', [p.id, market.venue]);
      const onchain = await read(p.chain, p.contract, B, 'positions', [p.owner, p.token]);
      let amount = BigInt(onchain.amount);
      if (amount === 0n) continue; // withdrawn, sold or ended by the owner: reconcile settles it
      // Past its selling time (30 days after its budget ended): the contract refuses any sale now; the coins are the
      // user's to withdraw (second AI audit, L-1).
      if (Number(onchain.sellUntil) * 1000 < Date.now()) {
        await db.query(`UPDATE meme_budget_positions SET last_error = $2, next_attempt_at = now() + interval '1 day' WHERE id = $1`, [p.id, 'its selling time has ended (30 days after its budget): RektBull can\'t sell it any more; withdraw the coins on the Launches page']);
        continue;
      }
      if (market.venue === tx.VENUE.fourmeme_curve) amount -= amount % lp().FOURMEME_SELL_UNIT; // four.meme sells whole multiples of 10^9 units
      if (amount === 0n) continue;
      // Virtuals' early warning: once Virtuals' controls reach the coin or this hold, it's sold while a sale still works
      // (within the floor, as any exit), and the user is told what happened: the sale sent, or why it couldn't be. A
      // warning seen in the cache is read again now before it starts a sale. A read that fails leaves the usual rules.
      let vw = null;
      let blockedSeen = false; // the owner's wallet blocked in the latest reading, fresh or not: never told to withdraw then
      if (isVirtuals(p.chain, market.venue)) {
        const notRead = err => { logger.warn('meme budgets: Virtuals\' controls not read', { position: p.id, error: err.message }); return null; };
        vw = await virtualsWarnings(p.chain, p.contract, p.owner, p.token).catch(notRead);
        blockedSeen = Boolean(vw?.controls?.owner_blocked);
        if (vw?.list.length) {
          vw = await virtualsWarnings(p.chain, p.contract, p.owner, p.token, { fresh: true }).catch(notRead);
          if (vw) blockedSeen = Boolean(vw.controls?.owner_blocked);
        }
      }
      const warned = vw?.list.length ? vw : null;
      // One notice per reading of the controls (each warning names the values seen) and outcome: what RektBull did about it.
      const warnUser = async (outcome, title, then) => alertPosition(p, await noticeKey(p, `${warned.list.map(w => w.id).join(',')}:${outcome}`), `Virtuals changed its controls on it: ${title}`,
        `${virtuals.describe(warned.list)}. Virtuals coins' own code allows this at any time (your budget's disclosure says so). ${then}`);
      const withdraw = () => (blockedSeen ? ' Virtuals has blocked your wallet from receiving the coin, so it can\'t be withdrawn now.' : ' You can also withdraw it to your wallet on the Launches page.');
      const exec = await execOf(p.chain);
      const sim = await simulate(p.chain, p.contract, exec.address, tx.sellData(p.owner, p.token, market.venue, amount, tx.MAX_UINT));
      if (sim.delivered === undefined) {
        await db.query(`UPDATE meme_budget_positions SET last_error = $2, next_attempt_at = now() + interval '1 minute' WHERE id = $1`, [p.id, `a sale is refused by the contract: ${sim.error}`]);
        if (warned) await warnUser('refused', 'RektBull can\'t sell it now', `RektBull tried to sell it, but the contract refuses the sale now (${sim.error}). Nothing was sent; it keeps trying.${withdraw()}`);
        continue;
      }
      const valueNet = sim.delivered;
      await db.query('UPDATE meme_budget_positions SET last_value = $2 WHERE id = $1', [p.id, valueNet.toString()]);
      const why = warned ? { reason: 'virtuals_controls', text: virtuals.describe(warned.list) } : await exitReason({ ...p, cost: onchain.cost.toString() }, valueNet);
      if (!why) continue;
      const floor = tx.floorOf({ cost: onchain.cost, amount: onchain.amount, maxLossBps: onchain.maxLossBps }, amount);
      const q = quoteBy(p.chain, p.quote);
      if (sim.floor !== undefined || valueNet < floor) {
        await db.query(`UPDATE meme_budget_positions SET last_error = $2, next_attempt_at = now() + interval '1 minute' WHERE id = $1`, [p.id, `below the exit rule's floor: ${fmt(whole(valueNet))} ${q.symbol} now, ${fmt(whole(floor))} ${q.symbol} needed`]);
        const under = `it would bring ${fmt(whole(valueNet))} ${q.symbol}, under your budget's floor of ${fmt(whole(floor))} ${q.symbol}, which no sale can go below. Nothing was sent; RektBull keeps trying while it can't`;
        if (warned) await warnUser('floor', `it can't sell below your exit rule (${p.max_loss_bps / 100}%)`, `RektBull would sell it, but ${under}.${withdraw()}`);
        else await alertPosition(p, 'below_floor', `it can't sell below your exit rule (${p.max_loss_bps / 100}%)`, `RektBull would sell ${p.symbol || short(p.token)} (${why.text}), but ${under}${blockedSeen ? '. Virtuals has blocked your wallet from receiving the coin, so it can\'t be withdrawn now.' : '; you can also withdraw the coins to your wallet on the Launches page and sell them yourself.'}`);
        continue;
      }
      const slipped = valueNet * BigInt(10_000 - env.sniperSlippageBps) / 10_000n;
      const minOut = slipped > floor ? slipped : floor;
      // Claimed for this pass, or left to the pass that claimed it first (trade service second audit, TS-3): the re-read
      // under the sender compares the onchain position, which doesn't change until a sale lands.
      const claimed = await db.query(`UPDATE meme_budget_positions SET exit_reason = $2, last_error = NULL, next_attempt_at = now() + interval '30 seconds' WHERE id = $1 AND state = 'open' AND (next_attempt_at IS NULL OR next_attempt_at <= now())`, [p.id, why.reason]);
      if (!claimed.rowCount) continue;
      const hash = await withSender(async () => {
        // The position inspected, still the one in that slot (a buy since, a position ended and another begun, isn't sold
        // on what was read for this one): read again under the sender, or left for the next pass.
        const still = await read(p.chain, p.contract, B, 'positions', [p.owner, p.token]);
        if (BigInt(still.amount) !== BigInt(onchain.amount) || BigInt(still.cost) !== BigInt(onchain.cost)) return null;
        if (!(await db.query(`SELECT 1 FROM meme_budget_positions WHERE id = $1 AND state = 'open'`, [p.id])).rowCount) return null;
        return send(p.chain, p.contract, exec, tx.sellData(p.owner, p.token, market.venue, amount, minOut > 0n ? minOut : 1n),
          { budget_id: p.budget_id, position_id: p.id, side: 'sell', token: p.token, venue: market.venue, amount_in: amount, min_out: minOut, reason: why.reason });
      });
      // A hash is returned for a sale the chain refused too (send() records it failed): only one sent, or already landed
      // (confirmTrades() takes no sender lock, so it may have read its receipt by now), is on its way. One failed since it
      // went out (it reverted) was sent: only a refusal before it went out ("not sent: ...") is told as nothing sent.
      const out = hash ? (await db.query('SELECT state, error FROM meme_budget_trades WHERE tx_hash = $1', [hash])).rows[0] : null;
      const went = out?.state === 'sent' || out?.state === 'landed';
      if (went) sold++;
      if (out && warned) {
        if (went) await warnUser('sent', 'RektBull has sent a sale of it', `RektBull has sent a sale of it, never below your exit rule's floor (a sale pays you in VIRTUAL, which the coin doesn't control). Its result shows on the Launches page once it lands.`);
        else {
          const why = String(out.error || 'no reason given');
          const notSent = /^not sent: /.test(why);
          await warnUser('refused', 'RektBull can\'t sell it now', `RektBull tried to sell it, but the sale ${notSent ? 'was refused' : 'didn\'t go through'} (${why.replace(/^not sent: /, '').slice(0, 160)}).${notSent ? ' Nothing was sent;' : ''} it keeps trying.${withdraw()}`);
        }
      }
    } catch (err) {
      logger.error('meme budgets: an exit failed', { position: p.id, error: err.message });
      await db.query(`UPDATE meme_budget_positions SET last_error = $2, next_attempt_at = now() + interval '1 minute' WHERE id = $1`, [p.id, `RektBull's sniper: ${err.message}`.slice(0, 500)]);
    }
  }
  return sold;
}

/* ── Confirming and reconciling ── */

/** Sent buys and sales confirmed from their receipts (the contract's events); positions read back from the contract. */
/**
 * A privately sent trade that mustn't be sent again (a buy under the stop or past its deadline), or that wasn't seen in
 * 30 minutes, but that a relay may still hold: a no-op at its nonce (privateSend.noOpFor), signed once and recorded
 * before it's sent, then sent the usual way at each pass (the RPC may be down). Whichever of the two lands uses the
 * nonce, so the executor's later trades aren't held behind it. It moves nothing. False if there can never be one (the
 * trade was signed by another executor account); null if it couldn't be signed this time (KMS or the signature log
 * didn't answer), so the caller keeps the trade and it's tried again at each pass (noop_due).
 */
async function noOp(t) {
  const p = provider(t.chain);
  let raw = t.noop_raw;
  if (!raw) {
    let n;
    try { n = await privateSend.noOpFor(t.raw_tx, await executor(t.chain), p, `meme_budget:noop:${t.id}`); } catch (err) {
      if (err.noNoOp) { logger.warn('budgets: no no-op for a held trade', { tx: t.tx_hash, error: err.message }); return false; }
      // KMS, the executor's address or the signature log didn't answer this time: tried again at the next pass.
      // The decision is kept (noop_due), so the next pass tries again whatever else has changed.
      logger.warn('budgets: a no-op for a held trade couldn\'t be signed; trying again', { tx: t.tx_hash, error: err.message });
      await db.query(`UPDATE meme_budget_trades SET noop_due = true WHERE id = $1 AND state = 'sent'`, [t.id]);
      return null;
    }
    if (!(await db.query(`UPDATE meme_budget_trades SET noop_tx = $2, noop_raw = $3, noop_at = now() WHERE id = $1 AND state = 'sent' AND noop_tx IS NULL`, [t.id, n.hash, n.raw])).rowCount) return true;
    raw = n.raw;
  } else if (!t.noop_at || Date.now() - new Date(t.noop_at).getTime() > privateSend.NOOP_REPRICE_MS) raw = (await reprice(t, p)) || raw;
  await p.broadcastTransaction(raw).catch(err => {
    if (!alreadyOut(err)) logger.warn('budgets: a no-op in a held trade\'s place wasn\'t sent; trying again', { tx: t.tx_hash, error: (err.shortMessage || err.message || String(err)).slice(0, 200) });
  });
  return true;
}

/**
 * A no-op that hasn't been mined in NOOP_REPRICE_MS (the caller read neither it nor the trade landed): re-signed at the
 * same nonce with a higher fee (OPEN_ITEMS 13), never above the chain's ceiling (privateSend.noOpCeiling), and recorded
 * before it's sent, the one it replaces kept in noop_prev (either can still land, and either uses the nonce). Its raw,
 * or null to send the current one again: it can't be raised under the ceiling (the owners are told: noOpStuck), or
 * couldn't be signed this time. Either way tried again NOOP_REPRICE_MS on, not every pass.
 */
async function reprice(t, p) {
  const later = () => db.query(`UPDATE meme_budget_trades SET noop_at = now() WHERE id = $1 AND noop_tx = $2`, [t.id, t.noop_tx]);
  const ceiling = privateSend.noOpCeiling(t.chain);
  let n;
  try {
    n = await privateSend.noOpFor(t.raw_tx, await executor(t.chain), p, `meme_budget:noop:${t.id}:${(t.noop_prev || []).length + 1}`, { over: t.noop_raw, ceiling });
  } catch (err) {
    await later();
    if (err.atCeiling) {
      await privateSend.noOpStuck({ chain: t.chain, label: `meme_budget ${t.id}`, signer: privateSend.signerOf(t.raw_tx), nonce: t.nonce, ceiling, error: err.message })
        .catch(e => logger.warn('meme budgets: the owners weren\'t told of a stuck no-op', { tx: t.noop_tx, error: e.message }));
    } else logger.warn('meme budgets: a no-op couldn\'t be re-signed at a higher fee; sending it again as it is', { tx: t.noop_tx, error: err.message });
    return null;
  }
  const { rowCount } = await db.query(
    `UPDATE meme_budget_trades SET noop_prev = array_append(noop_prev, noop_tx), noop_tx = $3, noop_raw = $4, noop_at = now()
      WHERE id = $1 AND state = 'sent' AND noop_tx = $2`, [t.id, t.noop_tx, n.hash, n.raw]);
  if (!rowCount) return null;
  logger.warn('meme budgets: a no-op wasn\'t mined; re-signed at a higher fee', { tx: t.tx_hash, was: t.noop_tx, now: n.hash });
  return n.raw;
}

async function confirmTrades() {
  // Up to 100 per chain, so a chain whose RPC can't be reached (its trades kept as sent) never holds up another's.
  const { rows } = await db.query(
    `SELECT * FROM (SELECT t.*, b.contract, b.owner, row_number() OVER (PARTITION BY t.chain ORDER BY t.id) AS chain_rank
       FROM meme_budget_trades t JOIN meme_budgets b ON b.id = t.budget_id WHERE t.state = 'sent') s WHERE chain_rank <= 100 ORDER BY id`);
  // A retry the usual way is a new send: no buy is sent again under RektBull's emergency stop, nor a copy past its own
  // deadline (not_after, as its sender keeps to); sales, like every exit, are. Such a buy gets a no-op at its nonce
  // instead (noOp below), so it doesn't hold up the executor's later trades, exits included.
  // Read at each send, not once per pass: the stop may come on while a pass waits on the chain's receipts. The first
  // send the usual way is a new send too (the relays may never have taken it), so it keeps to the same rule.
  const maySend = async t => t.side !== 'buy' || !((t.not_after && Date.now() > new Date(t.not_after).getTime()) || await require('../admin/stops').isStopped('auto_trading'));
  const down = new Set();
  for (const t of rows) {
    if (down.has(t.chain)) continue;
    const failed = error => db.query(`UPDATE meme_budget_trades SET state = 'failed', error = $2 WHERE id = $1`, [t.id, String(error).slice(0, 500)]);
    // A receipt that couldn't be read (the RPC unreachable, or any error in its place) decides nothing this pass: not
    // landed, not unseen; nor do the chain's other trades, which wait for the next pass.
    const receipt = await provider(t.chain).getTransactionReceipt(t.tx_hash).catch(() => undefined);
    if (receipt === undefined) { down.add(t.chain); continue; }
    if (!receipt) {
      // The no-op sent at its nonce in its place has landed: it can't.
      // Any of its no-ops: one re-signed at a higher fee replaces the last, but the last may still be the one mined.
      if (t.noop_tx) {
        let nr = null;
        for (const h of [t.noop_tx, ...(t.noop_prev || [])]) {
          nr = await provider(t.chain).getTransactionReceipt(h).catch(() => undefined);
          if (nr !== null) break;
        }
        if (nr === undefined) { down.add(t.chain); continue; }
        if (nr) {
          await failed('it didn\'t land: a no-op used its place, so the executor\'s later trades aren\'t held behind it');
          if (t.position_id) await syncPosition(t.position_id).catch(err => logger.warn('meme budgets: a position wasn\'t read back', { position: t.position_id, error: err.message }));
          continue;
        }
      }
      const age = Date.now() - new Date(t.created_at).getTime();
      // Sent the usual way once after the grace period (however late the pass), and again only after an attempt that
      // couldn't reach the RPC, while it's under 30 minutes old. public_at is never cleared: it records that it may
      // have been sent the usual way, which its sender reads before marking a buy not sent.
      // Followed this way: sent privately, or sent the usual way (public_at, marked before that send).
      const tracked = t.raw_tx && (t.sent_via === 'private' || !!t.public_at);
      const due = tracked && age > privateSend.graceMs() && (!t.public_at || (t.public_retry && age < NOT_SEEN_MS));
      if (tracked && (t.noop_tx || t.noop_due)) {
        // A no-op is decided in its place: signed (if it couldn't be yet) and sent again each pass until it or the
        // trade lands (above). After 2 hours, it's failed only once the account's mined count is past its nonce; until
        // then the no-op is kept, and signed if it still couldn't be (KMS down all that time), so its nonce is never
        // left a gap that later trades, exits included, wait behind. Failed at once only if there can never be a no-op
        // (another executor signed it: not this account's nonce).
        if (age < NOOP_GIVE_UP_MS) { if (await noOp(t) === false) await failed('it wasn\'t seen onchain within 30 minutes'); }
        else {
          const used = await provider(t.chain).getTransactionCount(privateSend.signerOf(t.raw_tx), 'latest')
            .then(n => Number(n) > Number(t.nonce), () => undefined); // any error: decides nothing this pass
          if (used === undefined) { down.add(t.chain); continue; }
          if (!used) { if (await noOp(t) === false) await failed('it wasn\'t seen onchain within 30 minutes'); }
          else {
            // The trade may have landed between the two reads: read again, and leave it to the next pass if it did.
            const again = await provider(t.chain).getTransactionReceipt(t.tx_hash).catch(() => undefined);
            if (again === null) await failed('it wasn\'t seen onchain within 30 minutes');
          }
        }
      } else if (due && !(await maySend(t))) {
        // Held (the stop, its deadline): a no-op in its place; if there can never be one (another executor signed it), failed.
        if (await noOp(t) === false) await failed('it wasn\'t sent the usual way (RektBull\'s emergency stop, or its deadline), and no no-op can be signed in its place');
      }
      else if (due) {
        // Claimed only while still sent and not yet broadcast (or due a retry): a buy its sender has just marked not sent
        // isn't, nor one with a no-op decided in its place since this pass read it (its sender, refused after a relay
        // that didn't answer plainly). public_retry stays set until the attempt's outcome is recorded, so one cut short
        // (the worker stopped mid-send) is tried again at the next pass rather than taken as sent.
        if (!(await db.query(`UPDATE meme_budget_trades SET public_at = now(), public_retry = true WHERE id = $1 AND state = 'sent' AND (public_at IS NULL OR public_retry) AND noop_tx IS NULL AND NOT noop_due`, [t.id])).rowCount) continue;
        const done = () => db.query(`UPDATE meme_budget_trades SET public_retry = false WHERE id = $1`, [t.id]);
        await provider(t.chain).broadcastTransaction(t.raw_tx).then(done, async err => {
          const m = err.shortMessage || err.message || String(err);
          if (alreadyOut(err)) return done();
          // The RPC couldn't be reached: that says nothing about the trade (the relay may have landed it). Kept as sent,
          // and sent the usual way again at the next pass while it's under 30 minutes old; after that, the 30-minute check
          // settles it as before.
          if (privateSend.unreachable(err)) {
            if (age >= NOT_SEEN_MS) await done();
            return logger.warn('budgets: the usual way couldn\'t be reached for a privately sent trade; trying again', { tx: t.tx_hash, error: m });
          }
          // Refused: it can't land from here, but a relay may still hold it, and the executor's later trades (exits
          // included) may already be signed above its nonce. A no-op at its nonce in its place, failed once that lands;
          // failed now only if there can never be one.
          // The outcome is recorded before the retry mark is cleared, so an interruption in between leaves it to be tried
          // again, not taken as sent.
          if (await noOp(t) === false) await failed(`it didn't land privately and the usual way refused it: ${m}`);
          await done();
        });
      } else if (age > NOT_SEEN_MS) {
        // Not seen in 30 minutes. One sent privately may still be held by a relay, and the executor may have signed later
        // trades since, at later nonces: a no-op at its nonce (each pass) rather than a gap they'd wait behind, failed
        // once that lands (above); if there can never be one, failed as it is. One that couldn't be signed this time
        // (KMS down) keeps the trade for the next pass: failing it would leave its nonce a gap. One not followed this
        // way (recorded, never marked as sent) is failed: nextNonce doesn't count it.
        const n = tracked ? await noOp(t) : false;
        if (n === false) await failed('it wasn\'t seen onchain within 30 minutes');
      }
      continue;
    }
    if (receipt.status !== 1) { await failed('it reverted onchain'); if (t.position_id) await syncPosition(t.position_id); continue; }
    const ev = tx.events(receipt.logs, t.contract).find(e => e.name === (t.side === 'buy' ? 'BudgetBought' : 'BudgetSold') && String(e.args.owner).toLowerCase() === t.owner && String(e.args.token).toLowerCase() === t.token);
    await db.query(`UPDATE meme_budget_trades SET state = 'landed', result = $2 WHERE id = $1`, [t.id, ev ? JSON.stringify(tx.plain(Object.fromEntries(Object.entries(ev.args.toObject())))) : null]);
    if (t.position_id) await syncPosition(t.position_id, t.side === 'sell' ? t.reason : null);
    if (ev) await pointsFor(t, ev).catch(err => logger.warn('meme budgets: a trade\'s Points rebate was not priced', { tx: t.tx_hash, error: err.message }));
  }
}

/** RektBull Points: a rebate of the 1% the trade paid, priced now (rewards/points.js). Never blocks anything. */
async function pointsFor(t, ev) {
  if (!(ev.args.fee > 0n)) return;
  const { rows: [b] } = await db.query('SELECT account_id, quote FROM meme_budgets WHERE id = $1', [t.budget_id]);
  const q = quoteBy(t.chain, b.quote);
  const usd = await require('../providers/prices').usdPrice(q.priceId);
  if (usd > 0) await require('../rewards/points').safeCredit({ accountId: b.account_id, source: 'budget_trade', ref: t.tx_hash, feeUsd: whole(ev.args.fee) * usd });
}

/** A position's row from the contract's Position and the hold: its coins and cost, or closed when it's gone. */
async function syncPosition(id, soldFor = null) {
  const { rows: [p] } = await db.query('SELECT p.*, b.contract FROM meme_budget_positions p JOIN meme_budgets b ON b.id = p.budget_id WHERE p.id = $1', [id]);
  if (!p) return;
  const pos = await read(p.chain, p.contract, B, 'positions', [p.owner, p.token]);
  // The contract's position for this coin may now be another budget's (an ended position gives way to the owner's new
  // budget): this row's position is then over, and the new one has its own row (third AI audit re-review, RR-1).
  const { rows: [own] } = await db.query('SELECT budget_id FROM meme_budgets WHERE id = $1', [p.budget_id]);
  if (BigInt(pos.budgetId) !== 0n && own?.budget_id != null && BigInt(pos.budgetId) !== BigInt(own.budget_id)) {
    if (p.state === 'open') await db.query(`UPDATE meme_budget_positions SET state = 'withdrawn', exit_reason = COALESCE(exit_reason, 'ended'), closed_at = now() WHERE id = $1`, [id]);
    return;
  }
  if (BigInt(pos.budgetId) !== 0n && BigInt(pos.amount) > 0n) {
    await db.query(`UPDATE meme_budget_positions SET amount = $2, cost = $3, state = 'open' WHERE id = $1`, [id, pos.amount.toString(), pos.cost.toString()]);
  } else if (p.state === 'open' && BigInt(p.amount) === 0n) {
    await db.query('DELETE FROM meme_budget_positions WHERE id = $1', [id]); // never held anything: its buy didn't land
  } else if (p.state === 'open') {
    await db.query(`UPDATE meme_budget_positions SET state = $2, exit_reason = COALESCE($3, exit_reason), closed_at = now() WHERE id = $1`, [id, soldFor ? 'closed' : 'withdrawn', soldFor]);
  }
}

/** Budgets read back from the contract: cancelled, expired; prepared ones never opened are forgotten; positions synced. */
async function reconcile() {
  await db.query(`DELETE FROM meme_budgets WHERE state = 'prepared' AND created_at < now() - interval '30 minutes'`);
  const { rows } = await db.query(`SELECT * FROM meme_budgets WHERE state = 'open' LIMIT 500`);
  for (const b of rows) {
    if (new Date(b.valid_until) < new Date()) { await db.query(`UPDATE meme_budgets SET state = 'expired', closed_at = now() WHERE id = $1`, [b.id]); continue; }
    const ob = await read(b.chain, b.contract, B, 'budgets', [BigInt(b.budget_id)]).catch(() => null);
    if (ob && String(ob.owner).toLowerCase() !== b.owner) await db.query(`UPDATE meme_budgets SET state = 'cancelled', closed_at = now() WHERE id = $1`, [b.id]);
  }
  const { rows: open } = await db.query(`SELECT id FROM meme_budget_positions p WHERE state = 'open' AND NOT EXISTS (SELECT 1 FROM meme_budget_trades t WHERE t.position_id = p.id AND t.state = 'sent') LIMIT 200`);
  for (const p of open) await syncPosition(p.id).catch(err => logger.warn('meme budgets: a position wasn\'t read back', { position: p.id, error: err.message }));
}

async function alertBudget(b, id, severity, title, text) {
  await require('../services/myAgents').raise(b.account_id, [{
    kind: 'meme_order', severity, wallet: b.owner, dedupe: `meme-budget:${b.id}:${id}:${new Date().toISOString().slice(0, 10)}`, title: `${KIND_NAMES[b.kind] === 'copy' ? 'Copy budget' : 'Graduation sniper'} on ${CHAINS[b.chain].label}: ${title}`.slice(0, 200),
    detail: { reasons: [{ text, source: 'RektBull\'s budget service' }], link: '/launches#evm-budgets' },
  }]).catch(err => logger.warn('meme budgets: alert not raised', { budget: b.id, error: err.message }));
}
async function alertPosition(p, id, title, text) {
  await require('../services/myAgents').raise(p.account_id, [{
    kind: 'meme_order', severity: 'high', wallet: p.owner, dedupe: `meme-budget:pos:${p.id}:${id}`, title: `Budget's ${p.symbol || short(p.token)}: ${title}`.slice(0, 200),
    detail: { reasons: [{ text, source: 'RektBull\'s budget service' }], token: { chain: p.chain, token: p.token }, link: '/launches#evm-budgets' },
  }]).catch(err => logger.warn('meme budgets: alert not raised', { position: p.id, error: err.message }));
}

/**
 * A Virtuals notice's key: one per reading and outcome, and a reading seen again after another (a tax of 2%, then 3%,
 * then 2% again) is a new notice. The same reading and outcome as the position's latest notice keeps its key, so a
 * reading that stays the same is told once.
 */
async function noticeKey(p, reading) {
  const prefix = `meme-budget:pos:${p.id}:virtuals:`;
  const { rows: [last] } = await db.query(`SELECT dedupe_key FROM monitor_alerts WHERE account_id = $1 AND starts_with(dedupe_key, $2) ORDER BY id DESC LIMIT 1`, [p.account_id, prefix]);
  const m = last && /^(\d+):(.*)$/.exec(last.dedupe_key.slice(prefix.length));
  if (m && m[2] === reading) return `virtuals:${m[1]}:${reading}`;
  return `virtuals:${m ? Number(m[1]) + 1 : 1}:${reading}`;
}

/**
 * The trade service's pass: budgets and positions read back, trades confirmed, exits sold (never stopped); then,
 * unless the emergency stop is on, graduations watched and candidates checked, missed snipes and copies fired.
 */
async function tick() {
  const cfg = config();
  if (cfg.off || !env.databaseUrl) return { skipped: cfg.off || 'no database' };
  // A notice stored but never queued to the user's channels (raise() stores it, then queues it): queued again.
  await require('../alerts/dispatch').requeueUnsent('meme_order').catch(err => logger.warn('meme budgets: notices not queued again', { error: err.message }));
  // Reading back, confirming and exits protect money already in positions: never refused by a daily limit (a landed buy
  // left unread would never be watched for its exit).
  await usage.protective(async () => {
    await reconcile();
    await confirmTrades();
    await missedSales().catch(err => logger.warn('meme budgets: missed sales not checked', { error: err.message }));
  });
  const sold = await usage.protective(() => exits(cfg));
  if (await require('../admin/stops').isStopped('auto_trading')) return { sold, stopped: true };
  for (const chain of Object.keys(cfg.contracts)) await watchGraduations(chain).catch(err => logger.warn('meme budgets: graduations not read', { chain, error: err.message }));
  const checked = await runChecks(cfg);
  const { rows: due } = await db.query(`SELECT chain, token FROM meme_snipe_candidates WHERE state = 'passed' AND graduated_at IS NOT NULL AND fired_at IS NULL LIMIT 5`);
  for (const c of due) await fire(c.chain, c.token).catch(err => logger.error('meme budgets: a snipe failed', { ...c, error: err.message }));
  const { rows: copies } = await db.query(`SELECT id FROM meme_copy_signals WHERE state = 'pending' AND fired_at IS NULL ORDER BY id LIMIT 10`);
  for (const { id } of copies) await fireCopy(id).catch(err => logger.error('meme budgets: a copy failed', { signal: id, error: err.message }));
  return { sold, checked, fired: due.length, copies: copies.length };
}

let listener = null;
let exiting = null;
/** The trade service hears a copied wallet's buy or sale at once (NOTIFY from the Wallet Tracker); the tick catches the rest. */
async function listen() {
  if (listener || config().off || !env.databaseUrl) return;
  const client = await db.getPool().connect();
  listener = client;
  client.on('notification', msg => {
    if (msg.channel === COPY_CHANNEL && /^\d+$/.test(msg.payload)) {
      fireCopy(Number(msg.payload)).catch(err => logger.error('meme budgets: a copy failed', { signal: msg.payload, error: err.message }));
    } else if (msg.channel === EXIT_CHANNEL && !exiting) {
      exiting = usage.protective(() => exits(config())).catch(err => logger.error('meme budgets: exits failed', { error: err.message })).finally(() => { exiting = null; });
    }
  });
  client.on('error', err => { logger.warn('meme budgets: the listener\'s connection failed; the trade tick does what it missed', { error: err.message }); listener = null; client.release(err); setTimeout(() => listen().catch(() => {}), 5000).unref(); });
  await client.query(`LISTEN ${COPY_CHANNEL}; LISTEN ${EXIT_CHANNEL}`);
}
async function unlisten() {
  if (!listener) return;
  const c = listener;
  listener = null;
  await c.query('UNLISTEN *').catch(() => {});
  c.release();
}

/* ── The user's side (routes/memeBudgets.js) ── */

const num = (v, lo, hi, dflt, name) => {
  const n = v === undefined || v === null || v === '' ? dflt : Number(v);
  if (!Number.isFinite(n) || n < lo || n > hi) throw refuse(`${name} must be between ${lo} and ${hi}.`, 400);
  return n;
};

/** The typical market cap at graduation, from the sniper's own readings over 7 days: { median, count } in the quote asset. */
async function graduationMcap(chain) {
  return cached(`meme:budgets:grad-mcap:${chain}`, 600, async () => {
    const { rows } = await db.query(`SELECT mcap_at_graduation::text AS m FROM meme_snipe_candidates WHERE chain = $1 AND mcap_at_graduation IS NOT NULL AND graduated_at > now() - interval '7 days' ORDER BY mcap_at_graduation`, [chain]);
    if (!rows.length) return { median: null, count: 0 };
    const v = rows.map(r => whole(r.m));
    const mid = Math.floor(v.length / 2);
    return { median: v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2, count: v.length };
  });
}

/**
 * What the budget screen starts from, per chain and quote asset: Solana's defaults (agreed with the owner) in dollars,
 * in the quote asset at today's prices; the ceiling from measured graduations (snipe) or the user's own (copy).
 */
async function defaults(chain, quoteAddress = null, kind = 'snipe') {
  const q = quoteAddress ? quoteBy(chain, quoteAddress) : (kind === 'snipe' && chain === 'base' ? quotesOf(chain)[1] : quotesOf(chain)[0]);
  if (!q) throw refuse(`quote must be one of ${quotesOf(chain).map(x => x.symbol).join(', ')} on ${CHAINS[chain].label}.`, 400);
  const prices = require('../providers/prices');
  const [solUsd, qUsd] = await Promise.all([prices.usdPrice('coingecko:solana').catch(() => null), prices.usdPrice(q.priceId).catch(() => null)]);
  const inQ = sol => (solUsd && qUsd ? two(sol * solUsd / qUsd) : null);
  const m = kind === 'snipe' ? await graduationMcap(chain).catch(() => ({ median: null, count: 0 })) : { median: null, count: 0 };
  return {
    ...DEFAULTS, chain, kind, quote: q.address, quote_symbol: q.symbol, quote_usd: qUsd,
    buy: inQ(SOL_DEFAULTS.buy_sol), day: inQ(SOL_DEFAULTS.day_sol), total: inQ(SOL_DEFAULTS.total_sol),
    ceiling: m.median ? two(m.median * DEFAULTS.ceiling_multiple) : null,
    graduation_mcap: m.median ? { median: two(m.median), graduations: m.count, source: 'the market caps RektBull\'s sniper read at graduation over the last 7 days (the v2 pool\'s price times the supply)' } : null,
    note: kind === 'copy' ? 'The highest market cap a copied buy may pay: copies come at any stage of a coin, so set your own.'
      : m.median ? `${DEFAULTS.ceiling_multiple}× the typical market cap at graduation (${two(m.median)} ${q.symbol} over the last 7 days).` : 'There are no graduations measured yet to suggest a ceiling from: enter one.',
    amounts_note: solUsd && qUsd ? `The same as Solana's defaults (${SOL_DEFAULTS.buy_sol} SOL a buy, ${SOL_DEFAULTS.day_sol} a day, ${SOL_DEFAULTS.total_sol} in all), in ${q.symbol} at today's prices.` : 'Prices couldn\'t be read just now: enter the amounts.',
  };
}

/** The worst case and what enforces what, in plain words (CLAUDE.md, the exception on BNB Chain and Base). */
function disclosure({ chain, kind, symbol, total, day, buy, maxLossPct, usd }) {
  const d = n => (usd ? ` (about $${Math.round(n * usd).toLocaleString('en-US')})` : '');
  const pads = chain === 'bsc' ? 'four.meme\'s curve and its PancakeSwap pool' : 'Virtuals\' curve and its Uniswap pool, and Clanker coins\' Uniswap v4 pools';
  return {
    worst_case: `The most you can lose is your budget: ${total} ${symbol}${d(total)} in all, at most ${day} ${symbol}${d(day)} in any 24 hours, ${buy} ${symbol} a buy. ${RISK_LINE}`,
    checks_rule: kind === 'copy'
      ? 'Automatic copies only buy coins that passed RektBull\'s checks (the token check, and the bundle and insider check), run the moment the wallet you follow buys. That rule is RektBull\'s service, not the contract. A copy also sells when that wallet sells.'
      : 'Automatic buys only buy coins that passed RektBull\'s checks (the token check, and the bundle and insider check), checked again at graduation for insider sales and the pool\'s liquidity. That rule is RektBull\'s service, not the contract.',
    contract: `The contract (RektBull's Meme Budgets) enforces your limits even if RektBull were hacked: the amounts, the market-cap ceiling, buying only the launchpads' own coins on ${pads}, the coins only to your own hold, and no sale for less than what the coins cost less ${maxLossPct}%.`,
    launchpads: chain === 'bsc'
      ? 'Before a coin graduates, four.meme controls how it can be transferred (its transfer mode), for every holder, yours included. Your coins on its curve can move only as four.meme allows.'
      : "Virtuals coins' own code lets Virtuals, at any time, before and after graduation, block an address from receiving the coin and tax a contract's transfers of it at any rate. Your hold is a contract that sends only to you, so Virtuals coins in it could be frozen there or taken by that tax: a coin in your own wallet is less exposed. This is what the coin's code allows, not a claim that Virtuals has done it or would. RektBull reads these controls from the coin before each buy and while it holds one: if Virtuals blocks your wallet or your hold, makes your hold a \"liquidity pool\", or raises the tax above its usual 1%, budgets stop buying that coin and sell what your hold has of it, never below your floor, and you're told. That watch is RektBull's service, not the contract, and it can't stop Virtuals acting faster than a sale lands. Clanker coins have no such control.",
    exits: 'When to sell (the take-profit, the stop-loss, the time limit) is RektBull\'s service, never below that floor. You can change them at any time without signing. You can withdraw any coin to your own wallet at any time, and cancel the budget at any time; nothing RektBull does can stop either (only a coin\'s own code can stop its transfers: see above).',
    ...(maxLossPct >= 100 ? { any_price: 'Your exit rule allows a sale at any price: exits never get stuck in a crash, but if RektBull were hacked it could sell your coins for almost nothing. The most at stake is still your budget.' } : {}),
  };
}

/**
 * A budget for the sniper or copy buys on BNB Chain or Base: the calls for the user's wallet (wrap if needed, approve
 * the quote asset for every open budget on it, open the budget), simulated first. It opens when the user confirms
 * the transaction that sent openBudget.
 */
async function prepare(account, body = {}) {
  const chain = String(body.chain || '').toLowerCase();
  const cfg = await ready(chain);
  const owner = String(account.wallet || '').toLowerCase();
  if (!addr(owner)) throw refuse('Link an EVM wallet to your RektBull account first: the budget is opened from it.', 400);
  const kind = body.kind === undefined ? 'snipe' : body.kind;
  if (!KIND_NAMES[kind]) throw refuse('kind must be snipe (the graduation sniper) or copy (copying wallets you follow).', 400);
  const d = await defaults(chain, body.quote ? String(body.quote).toLowerCase() : (body.quote_symbol ? quotesOf(chain).find(x => x.symbol === String(body.quote_symbol).toUpperCase())?.address : null), kind);
  const q = quoteBy(chain, d.quote);
  if (kind === 'snipe' && chain === 'base' && q.symbol !== 'VIRTUAL') throw refuse('The graduation sniper on Base buys Virtuals coins graduating to Uniswap, in VIRTUAL. Clanker coins never graduate: copy budgets in WETH buy those.', 400);
  const { rows: openOnes } = await db.query(`SELECT id FROM meme_budgets WHERE account_id = $1 AND chain = $2 AND kind = $3 AND quote = $4 AND state = 'open' AND valid_until > now()`, [account.id, chain, kind, q.address]);
  if (openOnes.length) throw refuse(`You already have a ${KIND_NAMES[kind]} budget in ${q.symbol} on ${CHAINS[chain].label}. Cancel it first to open a new one (its coins stay yours).`, 409);
  const buy = num(body.buy, 1e-9, 1e9, d.buy, 'buy');
  const day = num(body.day, buy, 1e10, Math.max(d.day || 0, buy), 'day');
  const total = num(body.total, day, 1e11, Math.max(d.total || 0, day), 'total');
  const buysPerDay = Math.round(num(body.buys_per_day, 1, tx.MAX_BUYS, d.buys_per_day, 'buys_per_day'));
  const days = Math.round(num(body.days, 1, 30, d.days, 'days'));
  if ((body.ceiling === undefined || body.ceiling === null || body.ceiling === '') && !d.ceiling) throw refuse(`Enter a market-cap ceiling (in ${q.symbol}): ${kind === 'copy' ? 'the highest market cap a copied buy may pay' : 'no graduations are measured yet to suggest one'}.`, 400);
  const ceiling = num(body.ceiling, 1e-6, 1e12, d.ceiling, 'ceiling');
  const maxLossPct = num(body.max_loss_pct, 0, 100, d.max_loss_pct, 'max_loss_pct');
  const takeProfitX = num(body.take_profit_x, 1.01, 1000, d.take_profit_x, 'take_profit_x');
  const holdHours = body.max_hold_hours === null || body.max_hold_hours === 0 || body.max_hold_hours === 'off' ? null : num(body.max_hold_hours, 0.1, 720, d.max_hold_hours, 'max_hold_hours');
  const stopPct = body.stop_loss_pct === undefined || body.stop_loss_pct === null ? null : num(body.stop_loss_pct, 1, Math.max(1, maxLossPct), maxLossPct, 'stop_loss_pct');
  const p = {
    executor: cfg.executor, quote: q.address, perTradeMax: units(buy), periodMax: units(day), periodSecs: 86400, maxBuys: buysPerDay, totalMax: units(total),
    maxMcap: units(ceiling), validUntil: Math.floor(Date.now() / 1000) + days * 86400, maxLossBps: Math.round(maxLossPct * 100),
  };
  if (p.perTradeMax > p.periodMax) p.periodMax = p.perTradeMax;
  if (p.periodMax > p.totalMax) p.totalMax = p.periodMax;
  // The contract's own answer, before anything is sent: openBudget as the user (it moves no funds).
  const open = tx.openCall(cfg.contract, p);
  try { await provider(chain).call({ from: owner, to: cfg.contract, data: open.data }); } catch (err) {
    const e = tx.budgetError(tx.revertData(err));
    throw refuse(`In a simulation the contract refuses this budget${e ? ` (${e.name})` : `: ${err.shortMessage || err.message}`}. Nothing was sent.`);
  }
  // The approval covers this budget and what the user's other open budgets in this asset can still spend.
  const { rows: others } = await db.query(`SELECT total_max::text AS t FROM meme_budgets WHERE account_id = $1 AND chain = $2 AND quote = $3 AND state = 'open'`, [account.id, chain, q.address]);
  const approveFor = p.totalMax + others.reduce((s, r) => s + BigInt(r.t), 0n);
  const [held, allowed, native] = await Promise.all([
    read(chain, q.address, ERC20, 'balanceOf', [owner]).then(BigInt), read(chain, q.address, ERC20, 'allowance', [owner, cfg.contract]).then(BigInt), provider(chain).getBalance(owner).then(BigInt),
  ]);
  const calls = [];
  if (held < p.totalMax) {
    const need = p.totalMax - held;
    if (!q.wrapsNative) throw refuse(`Your wallet holds ${fmt(whole(held))} of the ${fmt(whole(p.totalMax))} VIRTUAL this budget can spend. Add VIRTUAL to your wallet first, or lower the total.`);
    if (native < need) throw refuse(`Your wallet holds ${fmt(whole(native))} ${q.native} and ${fmt(whole(held))} ${q.symbol}: not the ${fmt(whole(p.totalMax))} ${q.symbol} this budget can spend, plus the network fees.`);
    calls.push(tx.wrapCall(q.address, need, q.symbol));
  }
  if (allowed < approveFor) calls.push(tx.approveCall(q.address, cfg.contract, approveFor, q.symbol));
  calls.push(open);
  const { rows: [row] } = await db.query(
    `INSERT INTO meme_budgets (account_id, chain, contract, owner, executor, quote, quote_symbol, kind, per_trade, period_max, period_secs, max_buys, total_max, max_mcap, max_loss_bps, valid_until, take_profit_x, max_hold_hours, stop_loss_pct)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, to_timestamp($16), $17, $18, $19) RETURNING *`,
    [account.id, chain, cfg.contract, owner, cfg.executor, q.address, q.symbol, kind, p.perTradeMax.toString(), p.periodMax.toString(), p.periodSecs, p.maxBuys, p.totalMax.toString(), p.maxMcap.toString(), p.maxLossBps, p.validUntil, takeProfitX, holdHours, stopPct]);
  return {
    budget: view(row),
    disclosure: disclosure({ chain, kind, symbol: q.symbol, total, day, buy, maxLossPct, usd: d.quote_usd }),
    hold: await read(chain, cfg.contract, B, 'holdOf', [owner]).then(a => String(a).toLowerCase()).catch(() => null),
    costs: { fee: `RektBull's 1% of the ${q.symbol} each buy spends and of the ${q.symbol} each sale brings, taken by the contract. RektBull pays the network fees of buys and sales; you pay those of opening, cancelling and withdrawing.` },
    calls: { chain_id: '0x' + CHAINS[chain].chainId.toString(16), calls },
  };
}

async function own(account, id) {
  const { rows: [b] } = await db.query('SELECT * FROM meme_budgets WHERE id = $1 AND account_id = $2', [id, account.id]);
  if (!b) throw refuse('No such budget.', 404);
  return b;
}

/** The budget opened: read from the receipt of the transaction that sent openBudget (its BudgetOpened event). */
async function confirm(account, id, body = {}) {
  const b = await own(account, id);
  if (b.state === 'open') return { state: 'open', budget: view(b) };
  const hash = String(body.tx_hash || '').toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(hash)) throw refuse('tx_hash must be the transaction that opened the budget.', 400);
  const receipt = await provider(b.chain).getTransactionReceipt(hash).catch(() => null);
  if (!receipt) return { waiting: true, message: 'Not on the chain yet: try again in a few seconds.' };
  if (receipt.status !== 1) throw refuse('That transaction failed onchain: the budget wasn\'t opened.', 409);
  const ev = tx.events(receipt.logs, b.contract).find(e => e.name === 'BudgetOpened' && String(e.args.owner).toLowerCase() === b.owner);
  if (!ev) throw refuse('That transaction didn\'t open a budget for your wallet.', 409);
  const a = ev.args;
  if (String(a.executor).toLowerCase() !== b.executor || String(a.quote).toLowerCase() !== b.quote || BigInt(a.totalMax) !== BigInt(b.total_max) || BigInt(a.perTradeMax) !== BigInt(b.per_trade) || BigInt(a.maxMcap) !== BigInt(b.max_mcap) || Number(a.maxLossBps) !== b.max_loss_bps) {
    throw refuse('The budget opened onchain isn\'t the one prepared.', 409);
  }
  const { rows: [row] } = await db.query(`UPDATE meme_budgets SET state = 'open', budget_id = $2, open_tx = $3, confirmed_at = now() WHERE id = $1 AND state = 'prepared' RETURNING *`, [b.id, a.id.toString(), hash]);
  return { state: 'open', budget: view(row || b) };
}

/** The calls that cancel the budget (never blocked), and lower the approval to what the user's other budgets still need. */
async function cancel(account, id) {
  const b = await own(account, id);
  if (b.budget_id === null) { await db.query(`DELETE FROM meme_budgets WHERE id = $1 AND state = 'prepared'`, [b.id]); return { cancelled: true, calls: { chain_id: '0x' + CHAINS[b.chain].chainId.toString(16), calls: [] } }; }
  const { rows: others } = await db.query(`SELECT total_max::text AS t FROM meme_budgets WHERE account_id = $1 AND chain = $2 AND quote = $3 AND state = 'open' AND id <> $4`, [account.id, b.chain, b.quote, b.id]);
  const keep = others.reduce((s, r) => s + BigInt(r.t), 0n);
  return {
    note: keep ? `Your ${b.quote_symbol} stays approved for your other open budgets.` : `Your ${b.quote_symbol} approval is revoked.`,
    positions: 'Coins your budget bought stay in your hold and keep their exits until you withdraw them.',
    calls: { chain_id: '0x' + CHAINS[b.chain].chainId.toString(16), calls: [tx.cancelCall(b.contract, BigInt(b.budget_id)), tx.approveCall(b.quote, b.contract, keep, b.quote_symbol)] },
  };
}

/** The call that withdraws a position's coins from the hold to the user's own wallet (never blocked). */
async function withdraw(account, positionId) {
  const { rows: [p] } = await db.query(`SELECT p.*, b.contract FROM meme_budget_positions p JOIN meme_budgets b ON b.id = p.budget_id WHERE p.id = $1 AND p.account_id = $2`, [positionId, account.id]);
  if (!p) throw refuse('No such position.', 404);
  return { calls: { chain_id: '0x' + CHAINS[p.chain].chainId.toString(16), calls: [tx.withdrawCall(p.contract, p.token)] } };
}

/** The service's exit settings: changed at any time, no signature. The stop-loss can't be set below the onchain rule. */
async function setExits(account, id, body = {}) {
  const b = await own(account, id);
  const takeProfitX = num(body.take_profit_x, 1.01, 1000, Number(b.take_profit_x), 'take_profit_x');
  const hold = body.max_hold_hours === null || body.max_hold_hours === 0 || body.max_hold_hours === 'off' ? null : num(body.max_hold_hours, 0.1, 720, b.max_hold_hours ? Number(b.max_hold_hours) : DEFAULTS.max_hold_hours, 'max_hold_hours');
  const stop = body.stop_loss_pct === undefined ? b.stop_loss_pct : body.stop_loss_pct === null ? null : num(body.stop_loss_pct, 1, Math.max(1, b.max_loss_bps / 100), b.max_loss_bps / 100, 'stop_loss_pct');
  const { rows: [row] } = await db.query(`UPDATE meme_budgets SET take_profit_x = $2, max_hold_hours = $3, stop_loss_pct = $4 WHERE id = $1 RETURNING *`, [b.id, takeProfitX, hold, stop]);
  return { budget: view(row) };
}

function view(b) {
  return {
    id: b.id, chain: b.chain, chain_name: CHAINS[b.chain].label, kind: b.kind, state: b.state, budget_id: b.budget_id === null ? null : String(b.budget_id), contract: b.contract, owner: b.owner,
    quote: b.quote, quote_symbol: b.quote_symbol,
    buy: whole(b.per_trade), day: whole(b.period_max), buys_per_day: Number(b.max_buys), total: whole(b.total_max), ceiling: whole(b.max_mcap),
    max_loss_pct: b.max_loss_bps / 100, valid_until: b.valid_until, take_profit_x: Number(b.take_profit_x),
    max_hold_hours: b.max_hold_hours === null ? null : Number(b.max_hold_hours), stop_loss_pct: b.stop_loss_pct === null ? null : Number(b.stop_loss_pct),
    created_at: b.created_at, confirmed_at: b.confirmed_at,
  };
}

/** The user's budgets on BNB Chain and Base (with what each may still spend, from the contract), positions and trades. */
async function list(account) {
  const cfg = config();
  const { rows: budgets } = await db.query(`SELECT * FROM meme_budgets WHERE account_id = $1 AND state <> 'prepared' ORDER BY created_at DESC LIMIT 20`, [account.id]);
  const { rows: positions } = await db.query(`SELECT * FROM meme_budget_positions WHERE account_id = $1 ORDER BY opened_at DESC LIMIT 50`, [account.id]);
  const { rows: trades } = await db.query(`SELECT t.* FROM meme_budget_trades t JOIN meme_budgets b ON b.id = t.budget_id WHERE b.account_id = $1 ORDER BY t.id DESC LIMIT 30`, [account.id]);
  const prices = require('../providers/prices');
  const out = [];
  for (const row of budgets) {
    const b = view(row);
    const q = quoteBy(row.chain, row.quote);
    if (b.state === 'open' && !cfg.off) {
      const [ob, recent] = await Promise.all([read(row.chain, row.contract, B, 'budgets', [BigInt(row.budget_id)]), read(row.chain, row.contract, B, 'recentOf', [BigInt(row.budget_id)])]).catch(() => [null, null]);
      if (ob) { const r = tx.room(ob, recent, Math.floor(Date.now() / 1000)); b.room = { now: whole(r.amount), buys_left_today: r.buysLeft, used_today: whole(r.periodUsed), used_in_all: whole(ob.totalUsed), source: `the budget in RektBull's Meme Budgets contract on ${CHAINS[row.chain].label}, as the contract counts it` }; }
    }
    const usd = await prices.usdPrice(q.priceId).catch(() => null);
    out.push({ ...b, disclosure: disclosure({ chain: row.chain, kind: row.kind, symbol: row.quote_symbol, total: b.total, day: b.day, buy: b.buy, maxLossPct: b.max_loss_pct, usd }) });
  }
  return {
    off: cfg.off || null,
    chains: cfg.off ? [] : Object.keys(cfg.contracts).map(c => ({ chain: c, name: CHAINS[c].label, quotes: quotesOf(c).map(q => ({ address: q.address, symbol: q.symbol })) })),
    budgets: out,
    positions: positions.map(p => ({
      id: Number(p.id), budget_id: p.budget_id, chain: p.chain, token: p.token, symbol: p.symbol, state: p.state, venue: tx.VENUE_NAMES[p.venue],
      quote_symbol: quoteBy(p.chain, p.quote)?.symbol, cost: whole(p.cost), value: p.last_value === null ? null : whole(p.last_value), amount: p.amount, decimals: p.decimals,
      opened_at: p.opened_at, exit_reason: p.exit_reason, last_error: p.last_error, closed_at: p.closed_at, copy_wallet: p.copy_wallet,
    })),
    trades: trades.map(t => ({ chain: t.chain, side: t.side, token: t.token, state: t.state, reason: t.reason, tx_hash: t.tx_hash, explorer: CHAINS[t.chain].explorerTx ? CHAINS[t.chain].explorerTx(t.tx_hash) : null, error: t.error, at: t.created_at })),
  };
}

/** Recent snipes on a chain, for the screen: checked, passed, graduated, bought. */
async function recent(chain) {
  const { rows } = await db.query(`SELECT chain, token, symbol, launchpad, state, reason, checks, recheck, progress_pct, checked_at, graduated_at, fired_at, mcap_at_graduation::text AS mcap FROM meme_snipe_candidates WHERE ($1::text IS NULL OR chain = $1) AND checked_at IS NOT NULL ORDER BY COALESCE(graduated_at, checked_at) DESC LIMIT 30`, [chain || null]);
  return rows.map(r => ({ ...r, mcap: r.mcap ? whole(r.mcap) : null }));
}

module.exports = {
  DEFAULTS, SOL_DEFAULTS, COPY_CHANNEL, EXIT_CHANNEL, COPY_MAX_AGE_S, LOCK_ID,
  config, ready, contractCheck, marketOf, simulate, simulateBuy, checkCoin, quotesOf, watchGraduations, runChecks, fire, onFollowedBuy, copySellSignal, missedSales, fireCopy,
  exitReason, exits, confirmTrades, syncPosition, reconcile, tick, listen, unlisten,
  prepare, confirm, cancel, withdraw, setExits, list, recent, defaults, disclosure, graduationMcap,
  _setProvider: fn => { providerFor = fn || rpcProvider; providers.clear(); },
  _setExecutor: fn => { testExecutor = fn; },
  _virtualsWarnings: virtualsWarnings,
};
