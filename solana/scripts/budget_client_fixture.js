#!/usr/bin/env node
/**
 * Transactions built and signed by the budget service's own code
 * (src/trade/solanaBudgetTx.js, src/trade/solanaOrderProgram.js), for
 * tests/budget_client.rs to run against the compiled program on LiteSVM, with
 * the stand-in exchange at PumpSwap's address. Every key here is a throwaway
 * test key made from a fixed seed (the user's is 32 bytes of 7, as in the
 * program's other tests); none controls anything on mainnet.
 *
 *   node solana/scripts/budget_client_fixture.js   writes programs/rektbull-orders/tests/budget_client.json
 *
 * test/solanaBudgets.test.js checks the committed file matches what this
 * builds now, so the Rust test always runs today's code.
 */
const path = require('path');
const k = require('@solana/kit');
const op = require('../../src/trade/solanaOrderProgram');
const btx = require('../../src/trade/solanaBudgetTx');
const tx = require('../../src/trade/solanaOrderTx');
const { fromSeed } = require('../../src/trade/solanaExecutor');

const PROGRAM = 'CYiK4necGUc4CZZmGM9CALRAurATaE1qR3dc6UJoUAsZ'; // declare_id! in the program (a placeholder until deployment)
const FEE_WALLET = 'FeeWa11et1111111111111111111111111111111111'; // the program's FEE_WALLET (a placeholder too)
const NOW = 1_800_000_000;
const SOL = 1_000_000_000n;
const SUPPLY = 1_000_000_000_000_000n; // a billion coins of 6 decimals, as pump.fun's
const BLOCKHASH = 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi';
// PumpSwap's own buy_exact_quote_in_v2 and sell_v2 ids: the stand-in exchange sits at PumpSwap's address and skips them.
const BUY = Buffer.from([194, 171, 28, 70, 104, 77, 91, 47]);
const SELL = Buffer.from([93, 246, 130, 60, 231, 233, 64, 178]);

// op 0x80: PumpSwap's layout, the pool first (the stand-in ignores it; the program checks it's the coin's canonical pool).
const mockData = (id, x, y, op = 0) => { const b = Buffer.alloc(17); b[0] = op; b.writeBigUInt64LE(BigInt(x), 1); b.writeBigUInt64LE(BigInt(y), 9); return Buffer.concat([id, b]).toString('base64'); };
const m = (pubkey, isWritable = false, isSigner = false) => ({ pubkey, isSigner, isWritable });

async function build() {
  const user = fromSeed(Buffer.alloc(32, 7));
  const exec = fromSeed(Buffer.alloc(32, 9));
  const coin = fromSeed(Buffer.alloc(32, 13)).address;
  const [vault] = await k.getProgramDerivedAddress({ programAddress: k.address(op.P.pumpAmm), seeds: [Buffer.from('vault')] });
  const [vaultCoin, vaultWsol] = [await op.ataOf(vault, op.P.token, coin), await op.ataOf(vault, op.P.token, op.WSOL)];
  const transit = await op.transitOf(PROGRAM, user.address);
  const [transitCoin, transitWsol] = [await op.ataOf(transit, op.P.token, coin), await op.ataOf(transit, op.P.token, op.WSOL)];
  const hold = await op.holdOf(PROGRAM, user.address);
  const holdCoin = await op.ataOf(hold, op.P.token, coin);
  const userWsol = await op.ataOf(user.address, op.P.token, op.WSOL);
  const userCoin = await op.ataOf(user.address, op.P.token, coin);
  const feeWsol = await op.ataOf(FEE_WALLET, op.P.token, op.WSOL);
  const position = await op.positionOf(PROGRAM, user.address, coin);
  const signers = { user, exec };

  const signed = async (payer, instructions, who) => {
    const c = tx.compile({ payer, instructions, blockhash: BLOCKHASH, lastValidBlockHeight: 1000 });
    let wire = c.transaction;
    let t = c.tx;
    for (const s of who) {
      const sig = await signers[s].sign(c.messageBytes);
      wire = tx.withSignature(t, signers[s].address, sig);
      t = { ...t, signatures: { ...t.signatures, [k.address(signers[s].address)]: Uint8Array.from(sig) } };
    }
    return { tx: wire, bytes: c.bytes };
  };

  // 1. The budget: 0.2 SOL a buy, 0.5 SOL a day, 4 buys a day, 1 SOL in all, a 150 SOL market-cap ceiling, a week,
  //    the exit rule at 50%. The user wraps 1 SOL and approves it.
  const limits = { perTradeMax: SOL / 5n, periodMax: SOL / 2n, periodSecs: 86400, maxBuys: 4, totalMax: SOL, maxMcapLamports: 150n * SOL, validUntil: NOW + 7 * 86400, maxLossBps: 5000 };
  const placed = await btx.placeInstructions({ program: PROGRAM, owner: user.address, executor: exec.address, nonce: 1n, limits, wrapLamports: SOL, approveAmount: SOL, units: 100_000 });
  const budget = placed.budget;

  // A buy through the stand-in exchange: it takes `spend` of transit's wrapped SOL and pays `coins` to transit.
  const buy = async (amountIn, coins) => {
    const spend = btx.buySwapAmount(amountIn);
    const swap = {
      programId: op.P.pumpAmm, data: mockData(BUY, spend, coins, 0x80),
      accounts: [m(await require('../../src/trade/pumpSwap').canonicalPool(coin), true), m(transit, true, true), m(transitWsol, true), m(op.WSOL), m(vaultWsol, true), m(vaultCoin, true), m(coin), m(transitCoin, true), m(vault), m(op.P.token), m(op.P.token)],
    };
    const b = await btx.buyInstructions({ program: PROGRAM, executor: exec.address, owner: user.address, budget, token: coin, tokenProgram: op.P.token, feeWallet: FEE_WALLET, swap, amountIn, minOut: 1n, units: 400_000, microLamports: 1000 });
    return signed(exec.address, b.instructions, ['exec']);
  };
  // A sale through it: `amount` coins from transit, `wsolOut` wrapped SOL to transit's wrapped-SOL account.
  const sell = async (amount, wsolOut) => {
    const swap = {
      programId: op.P.pumpAmm, data: mockData(SELL, amount, wsolOut, 0x80),
      accounts: [m(await require('../../src/trade/pumpSwap').canonicalPool(coin), true), m(transit, true, true), m(transitCoin, true), m(coin), m(vaultCoin, true), m(vaultWsol, true), m(op.WSOL), m(transitWsol, true), m(vault), m(op.P.token), m(op.P.token)],
    };
    const s = await btx.sellInstructions({ program: PROGRAM, executor: exec.address, owner: user.address, token: coin, tokenProgram: op.P.token, feeWallet: FEE_WALLET, payer: exec.address, swap, amount, minOut: 1n, units: 400_000 });
    return signed(exec.address, s.instructions, ['exec']);
  };
  const withdraw = await btx.withdrawInstructions({ program: PROGRAM, owner: user.address, token: coin, tokenProgram: op.P.token, payer: exec.address });
  const cancel = btx.cancelInstructions({ program: PROGRAM, owner: user.address, budget });
  // dex_buy, dex_sell and close_check as the service builds them (src/trade/solanaBudgetTx.js), for tests/budget_client.rs
  // to compare with the program's own account lists and argument encoding (Opus 5.5 audit, OS-2 and OS-3: the
  // signature's once-only record and its hash).
  const pool = fromSeed(Buffer.alloc(32, 21)).address;
  const venueSwap = { programId: op.P.raydiumCpmm, data: Buffer.from('0102030405').toString('base64'), accounts: [m(pool, true), m(transit, true, true), m(transitWsol, true), m(transitCoin, true)] };
  const check = { checker: exec.address, signature: Buffer.alloc(64, 3).toString('base64'), message: Buffer.from('RektBull check 1: a stand-in message').toString('base64'), deadline: NOW + 120 };
  const lastIx = built => { const i = built.instructions.at(-1); return { program: i.programAddress, accounts: i.accounts.map(x => ({ address: x.address, writable: !!(x.role & 1), signer: !!(x.role & 2) })), data: Buffer.from(i.data).toString('base64') }; };
  const dexBuy = await btx.dexBuyInstructions({ program: PROGRAM, executor: exec.address, owner: user.address, budget, token: coin, tokenProgram: op.P.token, feeWallet: FEE_WALLET, swap: venueSwap, amountIn: SOL / 10n, minOut: 7n, units: 400_000, check });
  const dexSell = await btx.dexSellInstructions({ program: PROGRAM, executor: exec.address, owner: user.address, token: coin, tokenProgram: op.P.token, feeWallet: FEE_WALLET, payer: exec.address, swap: venueSwap, amount: 5n, minOut: 6n, units: 400_000, check });
  const close = op.closeCheck({ program: PROGRAM, used: dexBuy.used, payer: exec.address });
  const dex = {
    venue: op.P.raydiumCpmm, pool, message: check.message, deadline: check.deadline, venue_data: venueSwap.data,
    buy: { amount_in: String(SOL / 10n), min_out: '7', ...lastIx(dexBuy) },
    sell: { amount: '5', min_out: '6', ...lastIx(dexSell) },
    close: lastIx({ instructions: [close] }),
  };
  const fee = op.feeOf(SOL / 10n); // 1% of the 0.1 SOL that left the user: what the exchange used plus the fee
  const net = out => out - op.feeOf(out);

  return {
    about: 'Built by solana/scripts/budget_client_fixture.js from src/trade/solanaBudgetTx.js; run by tests/budget_client.rs. Test keys only.',
    program: PROGRAM, fee_wallet: FEE_WALLET, now: NOW, user: user.address, executor: exec.address, coin, budget, position, hold, vault, dex,
    setup: {
      mints: [{ address: coin, decimals: 6, supply: String(SUPPLY) }, { address: op.WSOL, decimals: 9, supply: '0' }],
      token_accounts: [
        { address: vaultCoin, mint: coin, owner: vault, amount: String(SUPPLY / 2n) },
        { address: vaultWsol, mint: op.WSOL, owner: vault, amount: String(100n * SOL) },
      ],
      lamports: [{ address: user.address, lamports: String(10n * SOL) }, { address: exec.address, lamports: String(10n * SOL) }, { address: FEE_WALLET, lamports: String(SOL) }],
    },
    steps: [
      {
        name: 'the user places a budget: 1 SOL wrapped and approved, the limits, the ceiling and the exit rule', ...(await signed(user.address, placed.instructions, ['user'])), expect: 'ok',
        checks: [{ budget, exists: true }, { address: userWsol, token_delta: String(SOL), delegated: String(SOL) }],
      },
      {
        name: 'a buy at a price above the 150 SOL market-cap ceiling is refused onchain (0.1 SOL for 0.05% of the supply: 200 SOL)', ...(await buy(SOL / 10n, 500_000_000_000n)), expect: 'AboveMcap',
        checks: [{ address: userWsol, token_delta: '0' }, { position, exists: false }],
      },
      {
        name: 'the executor buys: 0.1 SOL for a million coins (a 100 SOL market cap), the coins to the user\'s hold, 1% to the fee wallet', ...(await buy(SOL / 10n, 1_000_000_000_000n)), expect: 'ok',
        checks: [{ address: holdCoin, token_delta: '1000000000000' }, { address: userWsol, token_delta: String(-SOL / 10n) }, { address: feeWsol, token_delta: String(fee) }, { position, exists: true, amount: '1000000000000', cost: String(SOL / 10n) }, { address: transit, lamports: '0' }],
      },
      {
        name: 'a sale below the exit rule is refused onchain (0.0495 SOL for coins that cost 0.1, a 50% rule)', ...(await sell(1_000_000_000_000n, 49_500_000n)), expect: 'BelowFloor',
        checks: [{ address: holdCoin, token_delta: '0' }],
      },
      {
        name: 'the executor sells half for 0.1 SOL (a take-profit at 2x): the SOL to the user as native SOL, 1% to the fee wallet', ...(await sell(500_000_000_000n, SOL / 10n)), expect: 'ok',
        checks: [{ address: user.address, lamports_delta: String(net(SOL / 10n)) }, { address: holdCoin, token_delta: '-500000000000' }, { position, exists: true, amount: '500000000000', cost: String(SOL / 20n) }, { address: transit, lamports: '0' }],
      },
      {
        name: 'the user withdraws the rest to their own wallet: the position closes', ...(await signed(user.address, withdraw.instructions, ['user'])), expect: 'ok',
        checks: [{ address: userCoin, token_delta: '500000000000' }, { position, exists: false }, { address: holdCoin, exists: false }],
      },
      { name: 'the user cancels the budget: it is gone', ...(await signed(user.address, cancel, ['user'])), expect: 'ok', checks: [{ budget, exists: false }] },
      { name: 'a cancelled budget can\'t buy', ...(await buy(SOL / 20n, 500_000_000_000n)), expect: 'AccountNotInitialized', checks: [{ address: userWsol, token_delta: '0' }] },
    ],
  };
}

const OUT = path.join(__dirname, '../programs/rektbull-orders/tests/budget_client.json');
const text = async () => `${JSON.stringify(await build(), null, 2)}\n`;

if (require.main === module) {
  text().then(t => { require('fs').writeFileSync(OUT, t); console.log(`wrote ${OUT}`); }).catch(err => { console.error(err); process.exit(1); });
}

module.exports = { build, text, OUT };
