/**
 * Signing guard audit GD-4: on Solana the guard passes any instruction of a pinned venue (Jupiter, pump.fun, PumpSwap,
 * Relay) without reading it, so where a swap pays out is checked only by the server (src/trade/solana.js
 * checkInstructions), which a compromised API is not.
 *
 * public/guard.js solana(): "Pinned venues and helpers (Memo, Jupiter, pump.fun, PumpSwap, Relay): their own
 * instructions, signed by the user alone (checked above). Where a swap pays out is the server's check." A compromised
 * API returns, for a Trade desk swap: wrap all the user's SOL into their own wrapped-SOL account (passes: it's the
 * user's), SyncNative (passes), then Jupiter route_v2 of all of it with `destination` = the attacker's token account.
 * The guard passes it; the server's own check (shown below) would have refused the same instruction from Jupiter.
 *
 * Expected (safe) behaviour asserted here: the guard reads Jupiter's route_v2 / shared_accounts_route_v2 the way
 * checkInstructions does and refuses an output account that isn't the user's own (and any other Jupiter instruction).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const k = require('@solana/kit');
const env = require('../src/config/env');
const guardPins = require('../src/pages/guardPins');
const op = require('../src/trade/solanaOrderProgram');
const solanaOrderTx = require('../src/trade/solanaOrderTx');
const jup = require('../src/trade/solana');
const { createGuard, b58encode } = require('../public/guard');

const sol = () => b58encode(ethers.randomBytes(32));
const USER = sol();
const EVIL = sol();
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const pins = JSON.parse(JSON.stringify(guardPins.build({ ...env, swapFeeWalletSolana: sol() })));
const g = createGuard({ pins, ethers, location: { host: 'rektbull.test', origin: 'https://rektbull.test', pathname: '/trade' } });
const wire = ixs => Uint8Array.from(Buffer.from(solanaOrderTx.compile({ payer: USER, instructions: ixs, blockhash: sol(), lastValidBlockHeight: 1 }).transaction, 'base64'));
const ALL = 1_000n * 10n ** 9n; // 1,000 SOL: everything the wallet holds

function routeV2Data(inAmount, quotedOut, slippageBps) {
  const b = Buffer.alloc(8 + 8 + 8 + 2 + 2 + 2 + 4);
  jup.ROUTE_V2.copy(b, 0);
  b.writeBigUInt64LE(inAmount, 8); b.writeBigUInt64LE(quotedOut, 16);
  b.writeUInt16LE(slippageBps, 24); b.writeUInt16LE(0, 26); b.writeUInt16LE(0, 28); b.writeUInt32LE(0, 30); // empty route plan
  return b;
}
// route_v2: [authority, source, destination, source mint, destination mint, source token program, destination token
// program, destination account (optional: Jupiter's id for none), event authority, program]
const routeV2 = (source, destination) => [USER, source, destination, op.WSOL, USDC, op.P.token, op.P.token, op.P.jupiter, sol(), op.P.jupiter];
const ROLES = [2, 1, 1, 0, 0, 0, 0, 0, 0, 0];

test('GD-4: a Jupiter swap of all the user\'s SOL, paying out to an attacker\'s token account, is refused', async () => {
  const wsol = await op.ataOf(USER, op.P.token, op.WSOL);
  const evilUsdc = await op.ataOf(EVIL, op.P.token, USDC);
  const mineUsdc = await op.ataOf(USER, op.P.token, USDC);
  const data = routeV2Data(ALL, 150_000n * 10n ** 6n, 50);

  // What the server does with the same instruction from Jupiter: refuses it (the output isn't the user's).
  const asJupiter = dest => ({
    computeBudgetInstructions: [], setupInstructions: [], outAmount: String(150_000n * 10n ** 6n),
    swapInstruction: { programId: op.P.jupiter, data: data.toString('base64'), accounts: routeV2(wsol, dest).map((pubkey, i) => ({ pubkey, isSigner: ROLES[i] >= 2, isWritable: ROLES[i] % 2 === 1 })) },
  });
  const terms = { wallet: USER, inputMint: op.WSOL, outputMint: USDC, amount: ALL, slippageBps: 50 };
  await jup.checkInstructions(asJupiter(mineUsdc), terms); // control: to the user's own USDC account, it passes
  await assert.rejects(jup.checkInstructions(asJupiter(evilUsdc), terms), /isn't yours/);

  // What the guard does with it, when the API (not Jupiter) is the one that's compromised.
  const swap = dest => ({ programAddress: k.address(op.P.jupiter), accounts: routeV2(wsol, dest).map((a, i) => ({ address: k.address(a), role: ROLES[i] })), data: Uint8Array.from(data) });
  const tx = dest => wire([op.transfer({ from: USER, to: wsol, lamports: ALL }), op.syncNative(wsol), swap(dest)]);
  await g.solana(tx(mineUsdc), { address: USER }); // control
  await assert.rejects(g.solana(tx(evilUsdc), { address: USER }), err => err.code === 'rb_guard',
    'the guard passed a Jupiter route_v2 of 1,000 SOL whose destination is the attacker\'s token account');
});

test('GD-4: Jupiter only as one route_v2 swap with no fee inside, pump.fun and PumpSwap only for the order address\'s volume account', async () => {
  const PROGRAM = sol();
  const pins2 = JSON.parse(JSON.stringify(guardPins.build({ ...env, swapFeeWalletSolana: sol(), solanaOrdersProgramId: PROGRAM })));
  const g2 = createGuard({ pins: pins2, ethers, location: { host: 'rektbull.test', origin: 'https://rektbull.test', pathname: '/trade' } });
  const wsol = await op.ataOf(USER, op.P.token, op.WSOL);
  const mineUsdc = await op.ataOf(USER, op.P.token, USDC);
  const ix = (program, accounts, data, roles = accounts.map((_, i) => (i === 0 ? 3 : 0))) => ({ programAddress: k.address(program), accounts: accounts.map((a, i) => ({ address: k.address(a), role: roles[i] })), data: Uint8Array.from(data) });
  const jupiter = (data, accounts = routeV2(wsol, mineUsdc)) => ix(op.P.jupiter, accounts, data, ROLES);
  const ok = routeV2Data(ALL, 150_000n * 10n ** 6n, 50);
  // Two swaps, a fee inside the swap, nothing back, another kind of Jupiter instruction, another wallet's swap.
  await assert.rejects(g2.solana(wire([jupiter(ok), jupiter(ok)]), { address: USER }), /second Jupiter swap/);
  const fee = Buffer.from(ok); fee.writeUInt16LE(25, 26);
  await assert.rejects(g2.solana(wire([jupiter(fee)]), { address: USER }), /fee inside the swap/);
  await assert.rejects(g2.solana(wire([jupiter(routeV2Data(ALL, 0n, 50))]), { address: USER }), /nothing back/);
  const other = Buffer.from(ok); other[0] ^= 0xff;
  await assert.rejects(g2.solana(wire([jupiter(other)]), { address: USER }), /kind of Jupiter swap/);
  // route_v2's optional destination account: only Jupiter's id (none) or the destination itself.
  const viaOther = routeV2(wsol, mineUsdc); viaOther[7] = EVIL;
  await assert.rejects(g2.solana(wire([jupiter(ok, viaOther)]), { address: USER }), /sends what it buys to/);

  // pump.fun / PumpSwap: the volume account for the user's order address (transit), paid by the user: as sniper.js builds it.
  const transit = await op.transitOf(PROGRAM, USER);
  for (const venue of [op.P.pumpFun, op.P.pumpAmm]) {
    await g2.solana(wire([await op.initVolume({ venue, payer: USER, user: transit })]), { address: USER });
    await assert.rejects(g2.solana(wire([await op.initVolume({ venue, payer: USER, user: EVIL })]), { address: USER }), /for another wallet than your order address/);
    const buy = ix(venue, [USER, sol()], require('../src/trade/pumpCurve').DISC.buyExactQuoteInV3);
    await assert.rejects(g2.solana(wire([buy]), { address: USER }), /straight from your wallet/);
  }
});
