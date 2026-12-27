/**
 * Signing guard audit GD-10: a "fee" to RektBull's pinned fee wallet can be any amount.
 *
 * public/guard.js generic() `transfer`/`transferFrom` and the Solana System/Token transfers accept any amount to a
 * pinned fee wallet (mayReceive / solDest / tokenDest). A compromised API can make the fee step of a trade, claim or
 * yield move send the user's whole balance to the fee wallet. It's RektBull's wallet, so the attacker doesn't get it,
 * but the user loses it until RektBull refunds it; the guard bounds a tip (to the user's saved amount) and four.meme's
 * fee rate (1%), not this.
 *
 * Fixed on Solana, where the Trade desk's fee is a SOL transfer next to the Jupiter swap it pays for: the guard holds it
 * to the pinned rate of that swap (a buy: of what it spends; a sale: of the SOL it returns), and refuses one with no
 * swap. On EVM, a fee transfer (a claim's or a Polymarket redemption's share) is a share of what the step delivers,
 * which the guard can't read: still unbounded there, and docs/SIGNING_GUARD.md says so (the money goes to RektBull's own
 * fee wallet, never an attacker's).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const env = require('../src/config/env');
const guardPins = require('../src/pages/guardPins');
const solanaOrderTx = require('../src/trade/solanaOrderTx');
const op = require('../src/trade/solanaOrderProgram');
const { address } = require('@solana/kit');
const jup = require('../src/trade/solana');
const { createGuard, b58encode } = require('../public/guard');

const sol = () => b58encode(ethers.randomBytes(32));
const USER = '0x' + 'ab'.repeat(20);
const SOL_USER = sol();
const SOL_FEE = sol();
const pins = JSON.parse(JSON.stringify(guardPins.build({ ...env, swapFeeWalletSolana: SOL_FEE })));
const g = createGuard({ pins, ethers, location: { host: 'rektbull.test', origin: 'https://rektbull.test', pathname: '/trade' } });

const USDC_SOL = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const wire = ixs => Uint8Array.from(Buffer.from(solanaOrderTx.compile({ payer: SOL_USER, instructions: ixs, blockhash: sol(), lastValidBlockHeight: 1 }).transaction, 'base64'));
function routeV2Data(inAmount, quotedOut) {
  const b = Buffer.alloc(34);
  jup.ROUTE_V2.copy(b, 0);
  b.writeBigUInt64LE(inAmount, 8); b.writeBigUInt64LE(quotedOut, 16); b.writeUInt16LE(50, 24);
  return b;
}
const ROLES = [2, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const swap = async (inMint, outMint, inAmount, quoted) => ({
  programAddress: address(op.P.jupiter),
  accounts: [SOL_USER, await op.ataOf(SOL_USER, op.P.token, inMint), await op.ataOf(SOL_USER, op.P.token, outMint), inMint, outMint, op.P.token, op.P.token, op.P.jupiter, sol(), op.P.jupiter].map((a, i) => ({ address: address(a), role: ROLES[i] })),
  data: Uint8Array.from(routeV2Data(inAmount, quoted)),
});
const fee = lamports => op.transfer({ from: SOL_USER, to: SOL_FEE, lamports });
const SOL1 = 10n ** 9n;

test('GD-10b: a "fee" of 1,000 SOL to the Solana fee wallet is refused, with or without a swap', async () => {
  await assert.rejects(g.solana(wire([fee(1_000n * SOL1)]), { address: SOL_USER }), /more than RektBull's 1% fee/);
  await assert.rejects(g.solana(wire([fee(1_000n * SOL1), await swap(op.WSOL, USDC_SOL, SOL1, 150n * 10n ** 6n)]), { address: SOL_USER }), /more than RektBull's 1% fee/);
});

test('GD-10: the Trade desk\'s SOL fee passes at its rate, of a buy\'s SOL and a sale\'s SOL, and no more', async () => {
  // A buy of 0.99 SOL: the user spends 1 SOL, 0.01 of it the fee (src/trade/solana.js: total × 1%, the swap the rest).
  const buy = await swap(op.WSOL, USDC_SOL, 990_000_000n, 150n * 10n ** 6n);
  await g.solana(wire([fee(10_000_000n), buy]), { address: SOL_USER });
  await assert.rejects(g.solana(wire([fee(10_100_000n), buy]), { address: SOL_USER }), /more than RektBull's 1% fee/);
  // A sale quoted 2 SOL back: the fee is 1% of it at most (of the least it may return, in fact).
  const sale = await swap(USDC_SOL, op.WSOL, 300n * 10n ** 6n, 2n * SOL1);
  await g.solana(wire([sale, fee(20_000_000n)]), { address: SOL_USER });
  await assert.rejects(g.solana(wire([sale, fee(20_000_002n)]), { address: SOL_USER }), /more than RektBull's 1% fee/);
  // Two transfers are added together.
  await assert.rejects(g.solana(wire([sale, fee(15_000_000n), fee(15_000_000n)]), { address: SOL_USER }), /more than RektBull's 1% fee/);
});
