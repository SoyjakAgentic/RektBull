/**
 * Trades straight on PumpSwap, pump.fun's AMM, where a coin goes when its
 * bonding curve completes. The graduation sniper buys there at migration, and
 * budgets' exits sell there (docs/BUDGET_ORDERS.md). A pool that has just
 * migrated may not have a Jupiter route yet, and going straight to the pool
 * keeps Jupiter out of the path.
 *
 * It uses PumpSwap's v2 trades (`buy_exact_quote_in_v2`, `sell_v2`): 17
 * accounts and no remaining accounts. The accounts are those of PumpSwap's
 * published IDL and docs (github.com/pump-fun/pump-public-docs,
 * idl/pump_amm.json and docs/instructions/PUMP_SWAP_TRADE_V2.md, read 28
 * November 2026), in their order. Every address is derived as the docs say,
 * except the buyback fee recipient: that is one of the 8 listed in PumpSwap's
 * GlobalConfig (`buyback_fee_recipients`), read from the chain.
 *
 * v2 trades don't work on cashback coins' pools (PumpSwap's error 6079);
 * `supportsV2` says so, and the caller skips them. Both instructions are on the
 * order program's list for budgets (PUMP_AMM_BUYS, PUMP_AMM_SELLS).
 *
 * Nothing here prices a trade for the user. The service simulates the whole
 * transaction, and the order program checks the budget's ceiling and exit rule
 * on what actually happened.
 */
const crypto = require('crypto');
const k = require('@solana/kit');
const { cached } = require('../lib/cache');
const { encode: b58encode } = require('../lib/base58');
const rpc = require('../providers/rpc');
const op = require('./solanaOrderProgram');

const AMM = op.P.pumpAmm;
const FEE_PROGRAM = 'pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ';
const disc = name => crypto.createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
const DISC = { buyExactQuoteInV2: disc('buy_exact_quote_in_v2'), sellV2: disc('sell_v2'), pool: crypto.createHash('sha256').update('account:Pool').digest().subarray(0, 8) };
/** GlobalConfig's buyback_fee_recipients: 8 + 32 + 8 + 8 + 1 + 8×32 + 8 + 32 + 32 + 32 + 1 + 7×32 + 1 (the IDL's field order). */
const BUYBACK_AT = 643;
const BUYBACK_COUNT = 8;

const enc = () => k.getAddressEncoder();
const bytesOf = a => Buffer.from(enc().encode(k.address(a)));
const pda = async (program, seeds) => (await k.getProgramDerivedAddress({ programAddress: k.address(program), seeds }))[0];
const dataOf = acct => (acct?.data?.[0] ? Buffer.from(acct.data[0], 'base64') : null);

/** PumpSwap's fixed addresses: its GlobalConfig, its event authority, and the Pump Fees program's config for it. */
async function fixed() {
  return {
    globalConfig: await pda(AMM, [Buffer.from('global_config')]),
    eventAuthority: await pda(AMM, [Buffer.from('__event_authority')]),
    feeConfig: await pda(FEE_PROGRAM, [Buffer.from('fee_config'), bytesOf(AMM)]),
  };
}

/**
 * A pool's state from its data, in the IDL's field order. `virtualQuote` is signed: the effective quote reserves are
 * the pool's quote account plus it (PumpSwap's docs, "Quoting: effective quote reserves").
 */
function poolState(data) {
  const b = Buffer.from(data);
  if (b.length < 261 || !b.subarray(0, 8).equals(DISC.pool)) return null;
  const key = at => b58encode(b.subarray(at, at + 32));
  const lo = b.readBigUInt64LE(245); const hi = b.readBigInt64LE(253);
  return {
    creator: key(11), baseMint: key(43), quoteMint: key(75), lpMint: key(107), poolBase: key(139), poolQuote: key(171),
    lpSupply: b.readBigUInt64LE(203), coinCreator: key(211), mayhem: b[243] === 1, cashback: b[244] === 1,
    virtualQuote: (hi << 64n) + lo,
  };
}

/** Whether a pool takes v2 trades: every pool but a cashback coin's (PumpSwap's error 6079). */
const supportsV2 = state => !!state && !state.cashback;

/** The buyback fee recipients PumpSwap's GlobalConfig lists (non-empty ones). */
function buybackRecipients(globalConfigData) {
  const b = Buffer.from(globalConfigData);
  const out = [];
  for (let i = 0; i < BUYBACK_COUNT; i++) {
    const at = BUYBACK_AT + i * 32;
    if (b.length < at + 32) break;
    const key = b.subarray(at, at + 32);
    if (key.some(x => x !== 0)) out.push(b58encode(key));
  }
  return out;
}

/** One buyback fee recipient (GlobalConfig is read at most every 10 minutes), spread over them as PumpSwap's own clients do. */
async function buybackRecipient() {
  const { globalConfig } = await fixed();
  const list = await cached('pumpswap:global:buyback', 600, async () => {
    const r = await rpc.solanaRpc('getMultipleAccounts', [[globalConfig], { encoding: 'base64' }]);
    return buybackRecipients(dataOf(r?.value?.[0]) || Buffer.alloc(0));
  });
  if (!list.length) throw new Error('PumpSwap\'s GlobalConfig lists no buyback fee recipient');
  return list[crypto.randomInt(list.length)];
}

/**
 * A pool read from the chain, with its two reserves: { pool, state, baseReserve, quoteReserve } (the quote reserve
 * effective: the account plus the virtual reserves). Null when it isn't a PumpSwap pool quoted in wrapped SOL.
 */
async function readPool(pool) {
  const r = await rpc.solanaRpc('getMultipleAccounts', [[pool], { encoding: 'base64' }]);
  const acct = r?.value?.[0];
  if (!acct || acct.owner !== AMM) return null;
  const state = poolState(dataOf(acct));
  if (!state || state.quoteMint !== op.WSOL) return null;
  const v = await rpc.solanaRpc('getMultipleAccounts', [[state.poolBase, state.poolQuote], { encoding: 'base64' }]);
  const amount = a => { const d = dataOf(a); return d && d.length >= 72 ? d.readBigUInt64LE(64) : null; };
  const baseReserve = amount(v?.value?.[0]); const quoteAccount = amount(v?.value?.[1]);
  if (baseReserve === null || quoteAccount === null) return null;
  return { pool, state, baseReserve, quoteReserve: quoteAccount + state.virtualQuote, baseProgram: v.value[0].owner };
}

/** The PumpSwap pool PumpSwap's migration made for a pump.fun coin: its canonical pool (index 0), as pump.fun's SDK derives it. */
async function canonicalPool(mint) {
  const poolAuthority = await pda(op.P.pumpFun, [Buffer.from('pool-authority'), bytesOf(mint)]);
  const index = Buffer.alloc(2); // u16 0
  return pda(AMM, [Buffer.from('pool'), index, bytesOf(poolAuthority), bytesOf(mint), bytesOf(op.WSOL)]);
}

/** The v2 accounts, in the docs' order, for `trader` (the user's transit) trading on `pool`. */
async function accounts({ pool, state, trader, baseProgram, buyback }) {
  const f = await fixed();
  const m = (pubkey, isWritable = false, isSigner = false) => ({ pubkey, isSigner, isWritable });
  const recipient = buyback || await module.exports.buybackRecipient();
  return [
    m(pool, true), m(trader, true, true), m(f.globalConfig), m(state.baseMint), m(state.quoteMint),
    m(await op.ataOf(trader, baseProgram, state.baseMint), true), m(await op.ataOf(trader, op.P.token, op.WSOL), true),
    m(state.poolBase, true), m(state.poolQuote, true), m(baseProgram), m(op.P.token), m(op.P.system),
    m(await op.volumeOf(AMM, trader), true), m(f.feeConfig), m(await op.ataOf(recipient, op.P.token, op.WSOL), true),
    m(f.eventAuthority), m(AMM),
  ];
}

const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };

/** buy_exact_quote_in_v2(spendable_quote_in, min_base_amount_out): `spend` lamports of wrapped SOL, fees included, for at least `minBase`. */
async function buySwap({ pool, state, trader, baseProgram, spend, minBase, buyback = null }) {
  if (!supportsV2(state)) throw new Error('a cashback coin\'s pool doesn\'t take v2 trades');
  return { programId: AMM, accounts: await accounts({ pool, state, trader, baseProgram, buyback }), data: Buffer.concat([DISC.buyExactQuoteInV2, u64(spend), u64(minBase)]).toString('base64'), label: 'PumpSwap (direct)' };
}

/** sell_v2(base_amount_in, min_quote_amount_out): `amount` of the coin for at least `minQuote` lamports of wrapped SOL, after fees. */
async function sellSwap({ pool, state, trader, baseProgram, amount, minQuote, buyback = null }) {
  if (!supportsV2(state)) throw new Error('a cashback coin\'s pool doesn\'t take v2 trades');
  return { programId: AMM, accounts: await accounts({ pool, state, trader, baseProgram, buyback }), data: Buffer.concat([DISC.sellV2, u64(amount), u64(minQuote)]).toString('base64'), label: 'PumpSwap (direct)' };
}

/**
 * The constant-product amounts before fees: coins out for `quoteIn`, or SOL out for `baseIn`. PumpSwap's fees
 * (LP, protocol, creator, buyback) come on top, so a caller sets its minimum below these by its slippage, which must
 * cover them.
 */
const quoteBuy = ({ baseReserve, quoteReserve }, quoteIn) => BigInt(baseReserve) * BigInt(quoteIn) / (BigInt(quoteReserve) + BigInt(quoteIn));
const quoteSell = ({ baseReserve, quoteReserve }, baseIn) => BigInt(quoteReserve) * BigInt(baseIn) / (BigInt(baseReserve) + BigInt(baseIn));
/** The pool's market cap now, in lamports: its price (effective quote over base reserves) times the coin's supply. */
const marketCap = ({ baseReserve, quoteReserve }, supply) => (BigInt(baseReserve) > 0n ? BigInt(quoteReserve) * BigInt(supply) / BigInt(baseReserve) : 0n);

module.exports = {
  AMM, FEE_PROGRAM, DISC, BUYBACK_AT, fixed, poolState, supportsV2, buybackRecipients, buybackRecipient, readPool, canonicalPool,
  accounts, buySwap, sellSwap, quoteBuy, quoteSell, marketCap,
};
