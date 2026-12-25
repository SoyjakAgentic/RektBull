/**
 * The Solana order program's client (solana/programs/rektbull-orders,
 * docs/SOLANA_ORDERS.md): its addresses, its instructions as bytes, and its
 * order accounts read back. Nothing here signs or sends; the order service
 * (solanaOrders.js) builds transactions from these.
 *
 * The layouts are the program's own (Anchor 0.32, Borsh): an instruction is
 * the first 8 bytes of sha256("global:<name>") then its arguments; an account
 * the first 8 of sha256("account:<Name>") then its fields; an event the first
 * 8 of sha256("event:<Name>"). solana/programs/rektbull-orders/tests/js_client.rs
 * runs transactions built here against the compiled program, so a layout that
 * drifts fails CI.
 */
const crypto = require('crypto');
const k = require('@solana/kit');

const P = {
  system: '11111111111111111111111111111111',
  token: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  token2022: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  ata: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  compute: 'ComputeBudget111111111111111111111111111111',
  pumpFun: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
  pumpAmm: 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA',
  jupiter: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
  // DEX pools and launchpads beyond pump.fun (the program's DEX_VENUES): a budget trades on them with its checker's
  // signature (dex_buy, dex_sell; docs/BUDGET_ORDERS.md "Solana DEX pools").
  raydiumAmm: '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8',
  raydiumCpmm: 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C',
  raydiumClmm: 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK',
  launchLab: 'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj',
  whirlpool: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
  meteoraDlmm: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
  meteoraDammV2: 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG',
  meteoraDbc: 'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN',
  ed25519: 'Ed25519SigVerify111111111111111111111111111',
  instructions: 'Sysvar1nstructions1111111111111111111111111',
};
const WSOL = 'So11111111111111111111111111111111111111112';
const TOKEN_PROGRAMS = new Set([P.token, P.token2022]);
/** The order account's size: 8 + Order::INIT_SPACE (4 keys, a bool, 6 u64/i64, a u8). */
const ORDER_SPACE = 8 + 32 * 4 + 1 + 8 * 6 + 1;
/**
 * A budget's size: 8 + Budget::INIT_SPACE (2 keys, 7 u64/i64, a u8, a u16, 32 remembered buys of 16 bytes, a u64, a u8,
 * then its checker and min_liquidity).
 */
const BUDGET_SPACE = 8 + 32 * 2 + 8 * 7 + 1 + 2 + 32 * 16 + 8 + 1 + 32 + 8;
/** A position's size: 8 + Position::INIT_SPACE (5 keys, a u16, 3 u64/i64, a u8, then its checker). */
const POSITION_SPACE = 8 + 32 * 5 + 2 + 8 * 3 + 1 + 32;
/** No checker: the default address (32 zero bytes), which turns the DEX venues off for a budget. */
const NO_CHECKER = '11111111111111111111111111111111';

const sha = s => crypto.createHash('sha256').update(s).digest();
const ix8 = name => sha(`global:${name}`).subarray(0, 8);
const DISC = {
  placeOrder: ix8('place_order'),
  cancelOrder: ix8('cancel_order'),
  fill: ix8('fill'),
  closeVolume: ix8('close_volume_account'),
  initVolume: ix8('init_user_volume_accumulator'), // pump.fun's and PumpSwap's own instruction
  order: sha('account:Order').subarray(0, 8),
  filled: sha('event:Filled').subarray(0, 8),
  // Budgets (docs/BUDGET_ORDERS.md).
  placeBudget: ix8('place_budget'),
  cancelBudget: ix8('cancel_budget'),
  budgetBuy: ix8('budget_buy'),
  budgetSell: ix8('budget_sell'),
  withdrawPosition: ix8('withdraw_position'),
  dexBuy: ix8('dex_buy'),
  dexSell: ix8('dex_sell'),
  closeCheck: ix8('close_check'),
  checkUsed: sha('account:CheckUsed').subarray(0, 8),
  budget: sha('account:Budget').subarray(0, 8),
  position: sha('account:Position').subarray(0, 8),
  budgetBought: sha('event:BudgetBought').subarray(0, 8),
  budgetSold: sha('event:BudgetSold').subarray(0, 8),
};

const enc = () => k.getAddressEncoder();
const bytesOf = a => Buffer.from(enc().encode(k.address(a)));
const b58 = bytes => k.getBase58Decoder().decode(Uint8Array.from(bytes));
const u64le = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i64le = n => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
const u16le = n => { const b = Buffer.alloc(2); b.writeUInt16LE(Number(n)); return b; };
/** Borsh's Vec<u8>: a u32 length, then the bytes. */
const vecU8 = bytes => { const v = Buffer.from(bytes); const len = Buffer.alloc(4); len.writeUInt32LE(v.length); return Buffer.concat([len, v]); };

async function pda(program, seeds) {
  const [addr] = await k.getProgramDerivedAddress({ programAddress: k.address(program), seeds });
  return addr;
}

/** The program's addresses for one owner: their transit, and the program's delegate. */
const delegateOf = program => pda(program, [Buffer.from('delegate')]);
const transitOf = (program, owner) => pda(program, [Buffer.from('transit'), bytesOf(owner)]);
const orderOf = (program, owner, nonce) => pda(program, [Buffer.from('order'), bytesOf(owner), u64le(nonce)]);
/** A budget, the owner's hold (the authority of the accounts a budget's coins are kept in), and a coin's position. */
const budgetOf = (program, owner, nonce) => pda(program, [Buffer.from('budget'), bytesOf(owner), u64le(nonce)]);
const holdOf = (program, owner) => pda(program, [Buffer.from('hold'), bytesOf(owner)]);
const positionOf = (program, owner, mint) => pda(program, [Buffer.from('position'), bytesOf(owner), bytesOf(mint)]);
/**
 * A checker's signature's once-only record (the program's CheckUsed, Opus 5.5 audit OS-2 and OS-3): at the SHA-256 of
 * the signed message, made by the dex_buy or dex_sell that uses it, so the same signature can't be used twice.
 * Returns { check, used }: the hash dex_buy and dex_sell take, and the record's address.
 */
async function checkRecordOf(program, message) {
  const check = sha(Buffer.from(message));
  return { check, used: await pda(program, [Buffer.from('check'), check]) };
}
/** pump.fun's and PumpSwap's per-trader volume account, and each one's Anchor event authority. */
const volumeOf = (venue, user) => pda(venue, [Buffer.from('user_volume_accumulator'), bytesOf(user)]);
const eventAuthorityOf = venue => pda(venue, [Buffer.from('__event_authority')]);
/** pump.fun's bonding curve for a mint: present while (and after) the coin is on pump.fun's curve. */
const bondingCurveOf = mint => pda(P.pumpFun, [Buffer.from('bonding-curve'), bytesOf(mint)]);
/** An associated token account. */
const ataOf = (owner, tokenProgram, mint) => pda(P.ata, [bytesOf(owner), bytesOf(tokenProgram), bytesOf(mint)]);

/* ── Instructions: { programAddress, accounts: [{ address, role }], data } (@solana/kit's shape) ── */

const R = k.AccountRole;
const w = a => ({ address: k.address(a), role: R.WRITABLE });
const r = a => ({ address: k.address(a), role: R.READONLY });
const ws = a => ({ address: k.address(a), role: R.WRITABLE_SIGNER });
const ix = (program, accounts, data) => ({ programAddress: k.address(program), accounts, data: new Uint8Array(data) });

/**
 * place_order(nonce, OrderParams). The owner signs and pays the order
 * account's rent (returned when it's filled or cancelled).
 */
async function placeOrder({ program, owner, nonce, executor, inputMint, outputMint, outputNative, amountIn, minAmountOut, validAfter = 0, validUntil }) {
  const order = await orderOf(program, owner, nonce);
  const data = Buffer.concat([
    DISC.placeOrder, u64le(nonce),
    bytesOf(executor), bytesOf(inputMint), bytesOf(outputMint), Buffer.from([outputNative ? 1 : 0]),
    u64le(amountIn), u64le(minAmountOut), i64le(validAfter), i64le(validUntil),
  ]);
  return { order, instruction: ix(program, [ws(owner), w(order), r(P.system)], data) };
}

/** cancel_order: the owner closes their order; its rent comes back to them. */
const cancelOrder = ({ program, owner, order }) => ix(program, [ws(owner), w(order)], DISC.cancelOrder);

/**
 * fill(amount_in, unwrap_in, venue_data), signed by the executor. Accounts in
 * the program's order; an optional account left out is passed as the
 * program's own address (Anchor's "None"). The venue's own accounts follow,
 * none of them a signer: the program signs for transit itself.
 */
function fill({ program, executor, order, owner, delegate, transit, source, inputMint, transitIn, inputTokenProgram,
  outputMint = null, transitOut = null, ownerOut = null, outputTokenProgram = null, feeWallet, feeIn = null, feeOut = null,
  venue, amountIn, unwrapIn = false, venueData, venueAccounts }) {
  const opt = (a, role) => (a ? { address: k.address(a), role } : r(program));
  const accounts = [
    ws(executor), w(order), w(owner), r(delegate), w(transit), w(source), r(inputMint), w(transitIn), r(inputTokenProgram),
    opt(outputMint, R.READONLY), opt(transitOut, R.WRITABLE), opt(ownerOut, R.WRITABLE), opt(outputTokenProgram, R.READONLY),
    w(feeWallet), opt(feeIn, R.WRITABLE), opt(feeOut, R.WRITABLE), r(venue), r(P.system),
    ...venueAccounts.map(a => ({ address: k.address(a.address), role: a.writable ? R.WRITABLE : R.READONLY })),
  ];
  const vd = Buffer.from(venueData);
  const len = Buffer.alloc(4); len.writeUInt32LE(vd.length);
  return ix(program, accounts, Buffer.concat([DISC.fill, u64le(amountIn), Buffer.from([unwrapIn ? 1 : 0]), len, vd]));
}

/* ── Budgets (docs/BUDGET_ORDERS.md) ── */

/**
 * place_budget(nonce, BudgetParams). The owner signs and pays the budget's rent (returned when they cancel it).
 * Amounts in lamports of wrapped SOL; `maxMcapLamports` is the highest market cap a buy's price may imply;
 * `maxLossBps` is the exit rule (0 to 10,000). `checker` is the key whose signature every trade beyond pump.fun needs
 * (RektBull's checks key, never the executor's; none turns those venues off), `minLiquidity` the least wrapped SOL a
 * DEX pool must hold for a buy in it.
 */
async function placeBudget({ program, owner, nonce, executor, perTradeMax, periodMax, periodSecs, maxBuys, totalMax, maxMcapLamports, validUntil, maxLossBps,
  checker = NO_CHECKER, minLiquidity = 0n }) {
  const budget = await budgetOf(program, owner, nonce);
  const data = Buffer.concat([
    DISC.placeBudget, u64le(nonce),
    bytesOf(executor), u64le(perTradeMax), u64le(periodMax), i64le(periodSecs), Buffer.from([Number(maxBuys)]),
    u64le(totalMax), u64le(maxMcapLamports), i64le(validUntil), u16le(maxLossBps), bytesOf(checker), u64le(minLiquidity),
  ]);
  return { budget, instruction: ix(program, [ws(owner), w(budget), r(P.system)], data) };
}

/** cancel_budget: the owner closes a budget; its rent comes back to them. Its positions stay. */
const cancelBudget = ({ program, owner, budget }) => ix(program, [ws(owner), w(budget)], DISC.cancelBudget);

/**
 * budget_buy(amount_in, min_out, unwrap_in, venue_data), signed by the executor: the owner's wrapped SOL (through
 * the delegate) for a coin, delivered to the owner's hold. Accounts in the program's order (BudgetBuy); the venue's
 * own follow, none a signer.
 */
const buyAccounts = ({ program, executor, budget, owner, delegate, transit, hold, source, transitIn, outputMint, transitOut, holdOut,
  outputTokenProgram, position, feeWallet, feeIn = null, venue }) => [
  ws(executor), w(budget), w(owner), r(delegate), w(transit), r(hold), w(source), r(WSOL), w(transitIn), r(P.token),
  r(outputMint), w(transitOut), w(holdOut), r(outputTokenProgram), w(position), w(feeWallet), feeIn ? w(feeIn) : r(program), r(venue), r(P.system),
];
const venueMetas = venueAccounts => venueAccounts.map(a => ({ address: k.address(a.address), role: a.writable ? R.WRITABLE : R.READONLY }));

function budgetBuy({ amountIn, minOut, unwrapIn = false, venueData, venueAccounts, ...a }) {
  return ix(a.program, [...buyAccounts(a), ...venueMetas(venueAccounts)],
    Buffer.concat([DISC.budgetBuy, u64le(amountIn), u64le(minOut), Buffer.from([unwrapIn ? 1 : 0]), vecU8(venueData)]));
}

/** The signature's once-only record (checkRecordOf), made by the trade, and the system program that makes it. */
const checkBytes = check => { const c = Buffer.from(check); if (c.length !== 32) throw new Error('check is the signed message\'s SHA-256 (32 bytes)'); return c; };

/**
 * dex_buy(amount_in, min_out, deadline, venue_data, check), signed by the executor: a budget's buy on a DEX pool or
 * launchpad beyond pump.fun. The accounts are budget_buy's, then the instructions sysvar, the signature's once-only
 * record (`used`, at `check`, the SHA-256 of the signed message: checkRecordOf) and the system program, then the
 * venue's. It must come right after the checker's Ed25519 instruction (checkInstruction) for the same trade.
 */
function dexBuy({ amountIn, minOut, deadline, venueData, venueAccounts, check, used, ...a }) {
  return ix(a.program, [...buyAccounts(a), r(P.instructions), w(used), r(P.system), ...venueMetas(venueAccounts)],
    Buffer.concat([DISC.dexBuy, u64le(amountIn), u64le(minOut), i64le(deadline), vecU8(venueData), checkBytes(check)]));
}

/**
 * budget_sell(amount, min_out, venue_data), signed by the position's executor: the coins from the owner's hold,
 * the SOL to the owner (at least the exit rule's floor, checked onchain). `transitWsol` for PumpSwap (it pays
 * wrapped SOL, unwrapped for the owner); none for pump.fun's curve.
 */
const sellAccounts = ({ program, executor, position, owner, hold, transit, mint, holdIn, transitIn, tokenProgram, transitWsol = null,
  feeWallet, payer, venue }) => [
  ws(executor), w(position), w(owner), r(hold), w(transit), r(mint), w(holdIn), w(transitIn), r(tokenProgram),
  transitWsol ? w(transitWsol) : r(program), transitWsol ? r(P.token) : r(program), w(feeWallet), w(payer), r(venue), r(P.system),
];

function budgetSell({ amount, minOut, venueData, venueAccounts, ...a }) {
  return ix(a.program, [...sellAccounts(a), ...venueMetas(venueAccounts)], Buffer.concat([DISC.budgetSell, u64le(amount), u64le(minOut), vecU8(venueData)]));
}

/**
 * dex_sell(amount, min_out, deadline, venue_data, check), signed by the position's executor: a sale on a DEX pool or
 * launchpad beyond pump.fun, `transitWsol` always (they pay wrapped SOL). Right after the checker's instruction; the
 * same once-only record as dex_buy.
 */
function dexSell({ amount, minOut, deadline, venueData, venueAccounts, check, used, ...a }) {
  return ix(a.program, [...sellAccounts(a), r(P.instructions), w(used), r(P.system), ...venueMetas(venueAccounts)],
    Buffer.concat([DISC.dexSell, u64le(amount), u64le(minOut), i64le(deadline), vecU8(venueData), checkBytes(check)]));
}

/**
 * close_check, which anyone may send: a used signature's record closed once its deadline has passed (the signature
 * can't be used again by then anyway), the rent back to `payer`, the executor that paid it (the record says which).
 */
const closeCheck = ({ program, used, payer }) => ix(program, [w(used), w(payer)], DISC.closeCheck);

/** A CheckUsed record read back: { payer, deadline }, or null when it isn't one. */
function decodeCheckUsed(data) {
  const d = Buffer.from(data);
  if (d.length < 8 + 32 + 8 || !d.subarray(0, 8).equals(DISC.checkUsed)) return null;
  return { payer: b58(d.subarray(8, 40)), deadline: Number(d.readBigInt64LE(40)) };
}

/** The checker's signature may be good for at most this long (the program's MAX_CHECK_TTL). */
const MAX_CHECK_TTL = 900;
/**
 * What the checker signs for one trade, byte for byte the program's check_message: "RektBull check 1", the program,
 * the budget (a buy) or the position (a sale), the coin, the venue, the pool, the side, the amount, the least out,
 * `seq` (the budget's totalUsed for a buy, the position's amount for a sale) and the deadline.
 */
function checkMessage({ program, target, coin, venue, pool, sell, amount, minOut, seq, deadline }) {
  return Buffer.concat([
    Buffer.from('RektBull check 1'), bytesOf(program), bytesOf(target), bytesOf(coin), bytesOf(venue), bytesOf(pool),
    Buffer.from([sell ? 1 : 0]), u64le(amount), u64le(minOut), u64le(seq), i64le(deadline),
  ]);
}

/**
 * Solana's Ed25519 program checking one signature (`signature`, 64 bytes) by `checker` of `message`, everything inside
 * this one instruction (the program refuses offsets into any other): the instruction just before dex_buy or dex_sell.
 */
function checkInstruction({ checker, signature, message }) {
  const sig = Buffer.from(signature); const msg = Buffer.from(message);
  if (sig.length !== 64) throw new Error('an Ed25519 signature is 64 bytes');
  const head = Buffer.alloc(16);
  const keyAt = 16; const sigAt = keyAt + 32; const msgAt = sigAt + 64;
  head[0] = 1; // one signature
  [sigAt, 0xffff, keyAt, 0xffff, msgAt, msg.length, 0xffff].forEach((v, i) => head.writeUInt16LE(v, 2 + 2 * i));
  return ix(P.ed25519, [], Buffer.concat([head, bytesOf(checker), sig, msg]));
}

/**
 * withdraw_position, signed by the owner: everything in the hold's account for the coin (`holdAccount`) to the owner's
 * own account for it, the coin's position (when open) closed, its rent to `payer` (the position's payer; needed only
 * when one is open), or to the owner when the payer's address is a program (second Opus audit, SO2-5).
 */
function withdrawPosition({ program, owner, hold, mint, holdAccount, ownerAccount, tokenProgram, position, payer = null }) {
  const accounts = [
    ws(owner), r(hold), r(mint), w(holdAccount), w(ownerAccount), r(tokenProgram), w(position),
    payer ? w(payer) : r(program),
  ];
  return ix(program, accounts, DISC.withdrawPosition);
}

/** SPL ApproveChecked (13): the owner lets `delegate` move up to `amount` of `mint` from `source`. */
function approveChecked({ tokenProgram, source, mint, delegate, owner, amount, decimals }) {
  return ix(tokenProgram, [w(source), r(mint), r(delegate), { address: k.address(owner), role: R.READONLY_SIGNER }], Buffer.concat([Buffer.from([13]), u64le(amount), Buffer.from([decimals])]));
}
/** SPL Revoke (5): the owner takes back the approval on `source`. */
const revoke = ({ tokenProgram, source, owner }) => ix(tokenProgram, [w(source), { address: k.address(owner), role: R.READONLY_SIGNER }], [5]);

/** SPL SyncNative (17): a wrapped-SOL account's token amount brought up to the SOL it holds. */
const syncNative = account => ix(P.token, [w(account)], [17]);
/** SPL CloseAccount (9): the owner closes their token account; its SOL (for wrapped SOL, all of it) goes to `to`. */
const closeAccount = ({ tokenProgram = P.token, account, to, owner }) => ix(tokenProgram, [w(account), w(to), { address: k.address(owner), role: R.READONLY_SIGNER }], [9]);
/** A plain SOL transfer (the System program's Transfer, 2). */
function transfer({ from, to, lamports }) {
  const b = Buffer.alloc(12); b.writeUInt32LE(2, 0); b.writeBigUInt64LE(BigInt(lamports), 4);
  return ix(P.system, [ws(from), w(to)], b);
}

/** The Associated Token Account program's create_idempotent (1), paid by `payer`. */
function createAtaIdempotent({ payer, ata, owner, mint, tokenProgram }) {
  return ix(P.ata, [ws(payer), w(ata), r(owner), r(mint), r(P.system), r(tokenProgram)], [1]);
}

/** pump.fun's or PumpSwap's init_user_volume_accumulator for `user` (here, the owner's transit), paid by `payer`. */
async function initVolume({ venue, payer, user }) {
  return ix(venue, [ws(payer), r(user), w(await volumeOf(venue, user)), r(P.system), r(await eventAuthorityOf(venue)), r(venue)], DISC.initVolume);
}

const cuLimit = units => ix(P.compute, [], [2, ...Buffer.from(Uint32Array.of(units).buffer)]);
function cuPrice(microLamports) {
  const b = Buffer.alloc(9); b[0] = 3; b.writeBigUInt64LE(BigInt(microLamports), 1);
  return ix(P.compute, [], b);
}

/* ── Reading back ── */

/** An order account's fields from its data (base64 or bytes); null when it isn't one. */
function decodeOrder(data) {
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data, typeof data === 'string' ? 'base64' : undefined);
  if (b.length < ORDER_SPACE || !b.subarray(0, 8).equals(DISC.order)) return null;
  let o = 8;
  const key = () => { const v = b58(b.subarray(o, o + 32)); o += 32; return v; };
  const u = () => { const v = b.readBigUInt64LE(o); o += 8; return v; };
  const i = () => { const v = b.readBigInt64LE(o); o += 8; return v; };
  const owner = key(); const executor = key(); const inputMint = key(); const outputMint = key();
  const outputNative = b[o++] === 1;
  const amountIn = u(); const minAmountOut = u(); const filledIn = u(); const validAfter = i(); const validUntil = i(); const nonce = u();
  return { owner, executor, inputMint, outputMint, outputNative, amountIn, minAmountOut, filledIn, validAfter, validUntil, nonce, bump: b[o] };
}

/** A budget's fields from its data; null when it isn't one. `recent` is its remembered buys (time, amount). */
function decodeBudget(data) {
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data, typeof data === 'string' ? 'base64' : undefined);
  if (b.length < BUDGET_SPACE || !b.subarray(0, 8).equals(DISC.budget)) return null;
  let o = 8;
  const key = () => { const v = b58(b.subarray(o, o + 32)); o += 32; return v; };
  const u = () => { const v = b.readBigUInt64LE(o); o += 8; return v; };
  const i = () => { const v = b.readBigInt64LE(o); o += 8; return v; };
  const owner = key(); const executor = key();
  const perTradeMax = u(); const periodMax = u(); const periodSecs = i(); const maxBuys = b[o++];
  const totalMax = u(); const totalUsed = u(); const maxMcapLamports = u(); const validUntil = i();
  const maxLossBps = b.readUInt16LE(o); o += 2;
  const recent = [];
  for (let n = 0; n < 32; n++) { const at = i(); const amount = u(); if (amount > 0n) recent.push({ at, amount }); }
  const nonce = u(); const bump = b[o++];
  const checker = key(); const minLiquidity = u();
  return { owner, executor, perTradeMax, periodMax, periodSecs, maxBuys, totalMax, totalUsed, maxMcapLamports, validUntil, maxLossBps, recent, nonce, bump,
    checker: checker === NO_CHECKER ? null : checker, minLiquidity };
}

/** A position's fields from its data; null when it isn't one. */
function decodePosition(data) {
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data, typeof data === 'string' ? 'base64' : undefined);
  if (b.length < POSITION_SPACE || !b.subarray(0, 8).equals(DISC.position)) return null;
  let o = 8;
  const key = () => { const v = b58(b.subarray(o, o + 32)); o += 32; return v; };
  const owner = key(); const budget = key(); const executor = key(); const payer = key(); const mint = key();
  const maxLossBps = b.readUInt16LE(o); o += 2;
  const cost = b.readBigUInt64LE(o); const amount = b.readBigUInt64LE(o + 8); const openedAt = b.readBigInt64LE(o + 16);
  const checker = b58(b.subarray(o + 25, o + 57));
  return { owner, budget, executor, payer, mint, maxLossBps, cost, amount, openedAt, bump: b[o + 24], checker: checker === NO_CHECKER ? null : checker };
}

/**
 * What a budget may still spend now, as the program works it out: its per-trade limit, what's left of its rolling
 * period and of its total, and how many buys are left in the period. `now` in seconds.
 */
function budgetRoom(bud, now) {
  const since = BigInt(now) - bud.periodSecs;
  const inWindow = bud.recent.filter(m => m.at >= since);
  const used = inWindow.reduce((t, m) => t + m.amount, 0n);
  const left = [bud.perTradeMax, bud.periodMax - used, bud.totalMax - bud.totalUsed].reduce((a, x) => (x < a ? x : a));
  const buysLeft = Math.max(0, bud.maxBuys - inWindow.length);
  return { amount: left > 0n && buysLeft > 0 && BigInt(now) <= bud.validUntil ? left : 0n, buysLeft, periodUsed: used };
}

/** The floor of a sale of `sold` of a position, as the program checks it: ceil(cost share × (10,000 − rule) / 10,000). */
function sellFloor(pos, sold) {
  const share = pos.cost * BigInt(sold) / pos.amount;
  return (share * BigInt(10000 - pos.maxLossBps) + 9999n) / 10000n;
}

/**
 * The "Program data:" lines that `program` itself logged (final review, FR-A5). The invoke stack is followed, so a line
 * logged by any other program in the transaction (a venue, or anything a venue calls) never counts; logs that were cut
 * short, or don't nest, give none. Without `program`, every line (for tests of the decoding alone).
 */
function ownData(logs, program) {
  const stack = []; const out = [];
  for (const l of logs || []) {
    let m;
    if ((m = /^Program (\w+) invoke \[\d+\]$/.exec(l))) stack.push(m[1]);
    else if ((m = /^Program (\w+) (success|failed)/.exec(l))) { if (stack[stack.length - 1] !== m[1]) return []; stack.pop(); }
    else if (/^Log truncated/.test(l)) return [];
    else if ((m = /^Program data: (.+)$/.exec(l)) && (!program || stack[stack.length - 1] === program)) out.push(m[1]);
  }
  return out;
}

/** The program's BudgetBought and BudgetSold events in a transaction's logs (only the program's own, given `program`). */
function budgetEvents(logs, program = null) {
  const out = [];
  for (const data of ownData(logs, program)) {
    const b = Buffer.from(data, 'base64');
    const key = at => b58(b.subarray(at, at + 32));
    if (b.length >= 8 + 128 + 40 && b.subarray(0, 8).equals(DISC.budgetBought)) {
      out.push({ type: 'bought', budget: key(8), owner: key(40), mint: key(72), position: key(104), amountIn: b.readBigUInt64LE(136), paid: b.readBigUInt64LE(144), fee: b.readBigUInt64LE(152), delivered: b.readBigUInt64LE(160), supply: b.readBigUInt64LE(168) });
    } else if (b.length >= 8 + 96 + 40 && b.subarray(0, 8).equals(DISC.budgetSold)) {
      out.push({ type: 'sold', position: key(8), owner: key(40), mint: key(72), sold: b.readBigUInt64LE(104), delivered: b.readBigUInt64LE(112), fee: b.readBigUInt64LE(120), cost: b.readBigUInt64LE(128), floor: b.readBigUInt64LE(136) });
    }
  }
  return out;
}

/** The program's Filled events in a transaction's logs ("Program data: <base64>"; only the program's own, given `program`). */
function filledEvents(logs, program = null) {
  const out = [];
  for (const data of ownData(logs, program)) {
    const b = Buffer.from(data, 'base64');
    if (b.length < 8 + 64 + 32 || !b.subarray(0, 8).equals(DISC.filled)) continue;
    out.push({ order: b58(b.subarray(8, 40)), owner: b58(b.subarray(40, 72)), amountIn: b.readBigUInt64LE(72), fee: b.readBigUInt64LE(80), delivered: b.readBigUInt64LE(88), minimum: b.readBigUInt64LE(96) });
  }
  return out;
}

/** The user's price for part of an order: ceil(min_amount_out × part / amount_in), as the program works it out. */
const minimumFor = (minAmountOut, part, amountIn) => (BigInt(minAmountOut) * BigInt(part) + BigInt(amountIn) - 1n) / BigInt(amountIn);
/** RektBull's fee on an output (rounded down): what the program takes from a sale for SOL. */
const feeOf = (amount, bps = 100n) => BigInt(amount) * BigInt(bps) / 10000n;

module.exports = {
  P, WSOL, TOKEN_PROGRAMS, ORDER_SPACE, BUDGET_SPACE, POSITION_SPACE, DISC, NO_CHECKER, MAX_CHECK_TTL,
  delegateOf, transitOf, orderOf, budgetOf, holdOf, positionOf, checkRecordOf, volumeOf, eventAuthorityOf, bondingCurveOf, ataOf,
  placeOrder, cancelOrder, fill, approveChecked, revoke, createAtaIdempotent, initVolume, cuLimit, cuPrice, syncNative, closeAccount, transfer,
  placeBudget, cancelBudget, budgetBuy, budgetSell, withdrawPosition, dexBuy, dexSell, closeCheck, checkMessage, checkInstruction,
  decodeOrder, filledEvents, ownData, minimumFor, feeOf, decodeBudget, decodePosition, decodeCheckUsed, budgetRoom, sellFloor, budgetEvents,
};
