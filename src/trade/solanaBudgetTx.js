/**
 * Budgets' transactions (docs/BUDGET_ORDERS.md), built from plain inputs (no
 * database, no network). These are what the user signs to place, cancel or
 * withdraw, and what the executor signs to buy or sell by a budget. The
 * budget service gathers the inputs. solana/scripts/budget_client_fixture.js
 * builds the same transactions for the program's own test chain
 * (tests/budget_client.rs), so what runs in CI is this code.
 */
const op = require('./solanaOrderProgram');

/**
 * What the user signs to place a budget, in one transaction:
 *   - their wrapped-SOL account (created when missing), with `wrapLamports` of their SOL moved into it;
 *   - once per exchange, pump.fun's and PumpSwap's volume account for their transit (`volumeVenues`), paid by them:
 *     without it the exchange would try to create it during a buy, from transit, which holds nothing;
 *   - the budget (place_budget): its limits, its market-cap ceiling and its exit rule;
 *   - the approval of the program's delegate on the wrapped-SOL account, for `approveAmount` (this budget's total
 *     plus what the user's other budgets and limit buys still need: an approval replaces the one before it).
 */
async function placeInstructions({ program, owner, executor, nonce, limits, wrapLamports, approveAmount, volumeVenues = [], units = null }) {
  const [delegate, transit, wsol] = await Promise.all([op.delegateOf(program), op.transitOf(program, owner), op.ataOf(owner, op.P.token, op.WSOL)]);
  const placed = await op.placeBudget({ program, owner, nonce, executor, ...limits });
  const instructions = [
    ...(units ? [op.cuLimit(units)] : []),
    op.createAtaIdempotent({ payer: owner, ata: wsol, owner, mint: op.WSOL, tokenProgram: op.P.token }),
    ...(BigInt(wrapLamports) > 0n ? [op.transfer({ from: owner, to: wsol, lamports: wrapLamports }), op.syncNative(wsol)] : []),
    ...await Promise.all(volumeVenues.map(venue => op.initVolume({ venue, payer: owner, user: transit }))),
    placed.instruction,
    op.approveChecked({ tokenProgram: op.P.token, source: wsol, mint: op.WSOL, delegate, owner, amount: approveAmount, decimals: 9 }),
  ];
  return { instructions, budget: placed.budget, delegate, transit, wsol };
}

/**
 * What the user signs to cancel a budget: the budget closed (its rent back). When it was the last thing using
 * their wrapped SOL, `revoke` takes back the approval and `unwrap` closes the account back into SOL.
 */
function cancelInstructions({ program, owner, budget, revoke = null, unwrap = null }) {
  return [
    op.cancelBudget({ program, owner, budget }),
    ...(revoke ? [op.revoke({ tokenProgram: op.P.token, source: revoke, owner })] : []),
    ...(unwrap ? [op.closeAccount({ account: unwrap, to: owner, owner })] : []),
  ];
}

/**
 * What the user signs to take a coin out of their hold: their own account for it (created when missing), and the
 * withdrawal. `payer` is the position's payer when a position is open (its rent and the hold account's go back to
 * them).
 */
async function withdrawInstructions({ program, owner, token, tokenProgram, payer = null }) {
  const [hold, position, ownerAccount] = await Promise.all([op.holdOf(program, owner), op.positionOf(program, owner, token), op.ataOf(owner, tokenProgram, token)]);
  const holdAccount = await op.ataOf(hold, tokenProgram, token);
  return {
    instructions: [
      op.createAtaIdempotent({ payer: owner, ata: ownerAccount, owner, mint: token, tokenProgram }),
      op.withdrawPosition({ program, owner, hold, mint: token, holdAccount, ownerAccount, tokenProgram, position, payer }),
    ],
    hold, holdAccount, ownerAccount, position,
  };
}

const budgetOf = (units, microLamports) => [...(units ? [op.cuLimit(units)] : []), ...(microLamports > 0 ? [op.cuPrice(microLamports)] : [])];
const venueAccountsOf = swap => swap.accounts.map(a => ({ address: a.pubkey, writable: !!a.isWritable }));
const dataOf = swap => (typeof swap.data === 'string' ? Buffer.from(swap.data, 'base64') : Buffer.from(swap.data));

/**
 * What the executor signs to buy a coin with a budget, through an exchange's buy (`swap`: { programId, accounts:
 * [{ pubkey, isSigner, isWritable }], data }, with transit as the trader):
 *   - transit's wrapped-SOL and coin accounts, the hold's account for the coin and, through PumpSwap, the fee wallet's
 *     wrapped-SOL account, each opened by the executor when missing (the program closes transit's after the buy and
 *     sends their rent back; the hold's is closed when its position sells out or is withdrawn);
 *   - the buy (budget_buy). `unwrapIn` for pump.fun's curve, which takes native SOL.
 */
async function buyInstructions({ program, executor, owner, budget, token, tokenProgram, feeWallet, swap, amountIn, minOut, unwrapIn = false, units = null, microLamports = 0 }) {
  const [delegate, transit, hold, source, position] = await Promise.all([
    op.delegateOf(program), op.transitOf(program, owner), op.holdOf(program, owner), op.ataOf(owner, op.P.token, op.WSOL), op.positionOf(program, owner, token),
  ]);
  const [transitWsol, transitCoin, holdCoin, feeIn] = await Promise.all([
    op.ataOf(transit, op.P.token, op.WSOL), op.ataOf(transit, tokenProgram, token), op.ataOf(hold, tokenProgram, token), unwrapIn ? null : op.ataOf(feeWallet, op.P.token, op.WSOL),
  ]);
  const open = (ata, mint, tp, who) => op.createAtaIdempotent({ payer: executor, ata, owner: who, mint, tokenProgram: tp });
  const instructions = [
    ...budgetOf(units, microLamports),
    open(transitWsol, op.WSOL, op.P.token, transit), open(transitCoin, token, tokenProgram, transit), open(holdCoin, token, tokenProgram, hold),
    ...(feeIn ? [open(feeIn, op.WSOL, op.P.token, feeWallet)] : []),
    op.budgetBuy({
      program, executor, budget, owner, delegate, transit, hold, source, transitIn: transitWsol, outputMint: token, transitOut: transitCoin, holdOut: holdCoin,
      outputTokenProgram: tokenProgram, position, feeWallet, feeIn, venue: swap.programId, amountIn, minOut, unwrapIn, venueData: dataOf(swap), venueAccounts: venueAccountsOf(swap),
    }),
  ];
  return { instructions, delegate, transit, hold, source, position, transitWsol, transitCoin, holdCoin, feeIn };
}

/**
 * What the executor signs to sell `amount` of a position by its exit rule, through an exchange's sale (`swap`, with
 * transit as the trader). Transit's coin account and (through PumpSwap, which pays wrapped SOL: `wrappedOut`) its
 * wrapped-SOL account are opened by the executor when missing. `payer` is the position's payer: the rent goes back
 * to them when it sells out.
 */
async function sellInstructions({ program, executor, owner, token, tokenProgram, feeWallet, payer, swap, amount, minOut, wrappedOut = true, units = null, microLamports = 0 }) {
  const [transit, hold, position] = await Promise.all([op.transitOf(program, owner), op.holdOf(program, owner), op.positionOf(program, owner, token)]);
  const [transitCoin, transitWsol, holdCoin] = await Promise.all([op.ataOf(transit, tokenProgram, token), op.ataOf(transit, op.P.token, op.WSOL), op.ataOf(hold, tokenProgram, token)]);
  const open = (ata, mint, tp) => op.createAtaIdempotent({ payer: executor, ata, owner: transit, mint, tokenProgram: tp });
  const instructions = [
    ...budgetOf(units, microLamports),
    open(transitCoin, token, tokenProgram), ...(wrappedOut ? [open(transitWsol, op.WSOL, op.P.token)] : []),
    op.budgetSell({
      program, executor, position, owner, hold, transit, mint: token, holdIn: holdCoin, transitIn: transitCoin, tokenProgram, transitWsol: wrappedOut ? transitWsol : null,
      feeWallet, payer, venue: swap.programId, amount, minOut, venueData: dataOf(swap), venueAccounts: venueAccountsOf(swap),
    }),
  ];
  return { instructions, transit, hold, position, transitCoin, transitWsol, holdCoin };
}

/**
 * A budget's buy on a DEX pool or launchpad (dex_buy; docs/BUDGET_ORDERS.md "Solana DEX pools"): the same accounts as
 * buyInstructions, and just before the buy, Solana's Ed25519 program checking the checker's signature of this exact
 * trade (`check`: { checker, signature, message, deadline }, from the checks service).
 */
async function dexBuyInstructions({ check, ...a }) {
  const built = await buyInstructions({ ...a, unwrapIn: false });
  built.instructions.pop(); // the budget_buy, replaced by the checked dex_buy
  const [transitWsol, transitCoin, holdCoin, feeIn] = [built.transitWsol, built.transitCoin, built.holdCoin, built.feeIn];
  const message = Buffer.from(check.message, 'base64');
  const { check: hash, used } = await op.checkRecordOf(a.program, message);
  built.used = used;
  built.instructions.push(
    op.checkInstruction({ checker: check.checker, signature: Buffer.from(check.signature, 'base64'), message }),
    op.dexBuy({
      program: a.program, executor: a.executor, budget: a.budget, owner: a.owner, delegate: built.delegate, transit: built.transit, hold: built.hold, source: built.source,
      transitIn: transitWsol, outputMint: a.token, transitOut: transitCoin, holdOut: holdCoin, outputTokenProgram: a.tokenProgram, position: built.position,
      feeWallet: a.feeWallet, feeIn, venue: a.swap.programId, amountIn: a.amountIn, minOut: a.minOut, deadline: check.deadline, venueData: dataOf(a.swap), venueAccounts: venueAccountsOf(a.swap),
      check: hash, used,
    }),
  );
  return built;
}

/** A position's sale on a DEX pool or launchpad (dex_sell), with the checker's instruction just before it. They pay wrapped SOL. */
async function dexSellInstructions({ check, ...a }) {
  const built = await sellInstructions({ ...a, wrappedOut: true });
  built.instructions.pop(); // the budget_sell, replaced by the checked dex_sell
  const message = Buffer.from(check.message, 'base64');
  const { check: hash, used } = await op.checkRecordOf(a.program, message);
  built.used = used;
  built.instructions.push(
    op.checkInstruction({ checker: check.checker, signature: Buffer.from(check.signature, 'base64'), message }),
    op.dexSell({
      program: a.program, executor: a.executor, position: built.position, owner: a.owner, hold: built.hold, transit: built.transit, mint: a.token, holdIn: built.holdCoin,
      transitIn: built.transitCoin, tokenProgram: a.tokenProgram, transitWsol: built.transitWsol, feeWallet: a.feeWallet, payer: a.payer, venue: a.swap.programId,
      amount: a.amount, minOut: a.minOut, deadline: check.deadline, venueData: dataOf(a.swap), venueAccounts: venueAccountsOf(a.swap),
      check: hash, used,
    }),
  );
  return built;
}

/** How much of a buy's SOL goes to the exchange: what's left after room for the 1%, which the program takes from what it didn't use. */
const buySwapAmount = amountIn => BigInt(amountIn) * 9900n / 10000n;

module.exports = { placeInstructions, cancelInstructions, withdrawInstructions, buyInstructions, sellInstructions, dexBuyInstructions, dexSellInstructions, buySwapAmount };
