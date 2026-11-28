#!/usr/bin/env node
/**
 * The budget service's direct PumpSwap trades (src/trade/pumpSwap.js, v2) in budget transactions
 * (src/trade/solanaBudgetTx.js), built and signed in Node against the copies of a live PumpSwap pool that
 * scripts/venue_fixtures.py saves (solana/fixtures/venues/), for tests/pumpswap_js.rs to run against PumpSwap's
 * real program. Test keys only (the user's is 32 bytes of 7, the executor's 32 bytes of 9).
 *
 *   python3 -I solana/scripts/venue_fixtures.py && node solana/scripts/pumpswap_js_fixture.js
 *
 * Writes solana/fixtures/venues/pumpswap_js.json (next to the copies, not committed: they come from mainnet).
 */
const fs = require('fs');
const path = require('path');
const k = require('@solana/kit');
const op = require('../../src/trade/solanaOrderProgram');
const ps = require('../../src/trade/pumpSwap');
const btx = require('../../src/trade/solanaBudgetTx');
const tx = require('../../src/trade/solanaOrderTx');
const { fromSeed } = require('../../src/trade/solanaExecutor');

const PROGRAM = 'CYiK4necGUc4CZZmGM9CALRAurATaE1qR3dc6UJoUAsZ';
const FEE_WALLET = 'FeeWa11et1111111111111111111111111111111111';
const SOL = 1_000_000_000n;
const BLOCKHASH = 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi';
const DIR = path.join(__dirname, '../fixtures/venues');
const account = a => JSON.parse(fs.readFileSync(path.join(DIR, 'accounts', `${a}.json`), 'utf8'));
const dataOf = a => Buffer.from(account(a).data, 'base64');

async function build() {
  const v = JSON.parse(fs.readFileSync(path.join(DIR, 'venues.json'), 'utf8'));
  const pool = v.pumpswap.accounts[0];
  const state = ps.poolState(dataOf(pool));
  if (!ps.supportsV2(state)) throw new Error('the copied pool is a cashback coin\'s: v2 trades don\'t work there; run venue_fixtures.py again');
  const coin = state.baseMint;
  const baseProgram = account(coin).owner;
  const supply = dataOf(coin).readBigUInt64LE(36);
  const reserves = { baseReserve: dataOf(state.poolBase).readBigUInt64LE(64), quoteReserve: dataOf(state.poolQuote).readBigUInt64LE(64) + state.virtualQuote };
  const spot = ps.marketCap(reserves, supply);
  // The buyback recipient whose wrapped-SOL account the copies hold (the copied trade's).
  const g = ps.buybackRecipients(dataOf((await ps.fixed()).globalConfig));
  const buyback = g.find(r => v.pumpswap.accounts.includes(r));
  if (!buyback) throw new Error('none of GlobalConfig\'s buyback recipients is among the copies');

  const user = fromSeed(Buffer.alloc(32, 7));
  const exec = fromSeed(Buffer.alloc(32, 9));
  const transit = await op.transitOf(PROGRAM, user.address);
  const hold = await op.holdOf(PROGRAM, user.address);
  const signers = { user, exec };
  const signed = async (payer, instructions, who) => {
    const c = tx.compile({ payer, instructions, blockhash: BLOCKHASH, lastValidBlockHeight: 1000 });
    let wire = c.transaction; let t = c.tx;
    for (const s of who) {
      const sig = await signers[s].sign(c.messageBytes);
      wire = tx.withSignature(t, signers[s].address, sig);
      t = { ...t, signatures: { ...t.signatures, [k.address(signers[s].address)]: Uint8Array.from(sig) } };
    }
    return { tx: wire, bytes: c.bytes };
  };

  const now = v.block_time;
  const limits = { perTradeMax: SOL / 5n, periodMax: SOL / 2n, periodSecs: 86400, maxBuys: 4, totalMax: SOL, maxMcapLamports: spot * 11n / 10n, validUntil: now + 7 * 86400, maxLossBps: 5000 };
  const low = { ...limits, maxMcapLamports: spot * 9n / 10n };
  const placeLow = await btx.placeInstructions({ program: PROGRAM, owner: user.address, executor: exec.address, nonce: 1n, limits: low, wrapLamports: SOL, approveAmount: SOL, volumeVenues: [op.P.pumpAmm], units: 200_000 });
  const placeHigh = await btx.placeInstructions({ program: PROGRAM, owner: user.address, executor: exec.address, nonce: 2n, limits, wrapLamports: 0n, approveAmount: SOL, units: 100_000 });

  const amountIn = SOL / 10n;
  const spend = btx.buySwapAmount(amountIn);
  const buyWith = async budget => {
    const swap = await ps.buySwap({ pool, state, trader: transit, baseProgram, spend, minBase: 1n, buyback });
    const b = await btx.buyInstructions({ program: PROGRAM, executor: exec.address, owner: user.address, budget, token: coin, tokenProgram: baseProgram, feeWallet: FEE_WALLET, swap, amountIn, minOut: 1n, units: 400_000 });
    return signed(exec.address, b.instructions, ['exec']);
  };
  // Sell a bit less than the buy is sure to bring (the constant-product amount less 5% for PumpSwap's fees), so the
  // amount fits the position whatever the exact fees: the rest is withdrawn.
  const expected = ps.quoteBuy(reserves, spend);
  const sellAmount = expected * 95n / 100n;
  const sellSwap = await ps.sellSwap({ pool, state, trader: transit, baseProgram, amount: sellAmount, minQuote: 1n, buyback });
  const sale = await btx.sellInstructions({ program: PROGRAM, executor: exec.address, owner: user.address, token: coin, tokenProgram: baseProgram, feeWallet: FEE_WALLET, payer: exec.address, swap: sellSwap, amount: sellAmount, minOut: 1n, units: 400_000 });
  const withdraw = await btx.withdrawInstructions({ program: PROGRAM, owner: user.address, token: coin, tokenProgram: baseProgram, payer: exec.address });
  const holdCoin = await op.ataOf(hold, baseProgram, coin);
  const userCoin = await op.ataOf(user.address, baseProgram, coin);
  const position = await op.positionOf(PROGRAM, user.address, coin);

  return {
    about: 'Built by solana/scripts/pumpswap_js_fixture.js from src/trade/pumpSwap.js and solanaBudgetTx.js against the copied pool; run by tests/pumpswap_js.rs. Test keys only.',
    user: user.address, executor: exec.address, fee_wallet: FEE_WALLET, pool, coin, spot_mcap: String(spot), hold_coin: holdCoin, user_coin: userCoin, position, sell_amount: String(sellAmount),
    steps: [
      { name: 'the user places a budget with a ceiling 10% under the pool\'s market cap (and PumpSwap\'s volume account for their transit)', ...(await signed(user.address, placeLow.instructions, ['user'])), expect: 'ok' },
      { name: 'its buy on PumpSwap is refused for the price', ...(await buyWith(placeLow.budget)), expect: 'AboveMcap' },
      { name: 'a second budget with a ceiling 10% over it', ...(await signed(user.address, placeHigh.instructions, ['user'])), expect: 'ok' },
      { name: 'the executor buys 0.1 SOL of the coin on PumpSwap (v2, built by pumpSwap.js), into the user\'s hold', ...(await buyWith(placeHigh.budget)), expect: 'ok', after: 'bought' },
      { name: 'the executor sells most of it back on PumpSwap (v2), the SOL to the user, by the exit rule', ...(await signed(exec.address, sale.instructions, ['exec'])), expect: 'ok', after: 'sold' },
      { name: 'the user withdraws the rest to their own wallet', ...(await signed(user.address, withdraw.instructions, ['user'])), expect: 'ok', after: 'withdrawn' },
    ],
  };
}

const OUT = path.join(DIR, 'pumpswap_js.json');
if (require.main === module) {
  build().then(j => { fs.writeFileSync(OUT, `${JSON.stringify(j, null, 2)}\n`); console.log(`wrote ${OUT}`); for (const s of j.steps) console.log(`${s.bytes} bytes: ${s.name}`); }).catch(err => { console.error(err); process.exit(1); });
}

module.exports = { build, OUT };
