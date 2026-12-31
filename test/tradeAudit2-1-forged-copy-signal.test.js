/**
 * Trade service second audit, TS-1: a followed wallet's "buy" that the wallet never made.
 *
 * Automatic copy budgets (memeBudgets, dexBudgets, sniper copies) buy whatever the Wallet Tracker reports a followed
 * wallet bought. The tracker counts a buy from token movements alone, without asking whether the wallet took part:
 *
 *   - EVM (walletTracker.tradesIn): "a token in and something out" is a swap with no transaction lookup. Anyone can
 *     deploy a contract that emits Transfer(followed wallet -> anyone) without moving anything, and send the followed
 *     wallet 1 wei of a real coin in the same transaction. The tracker reports the followed wallet buying that coin.
 *   - Solana (solanaTracker.tradesIn): a token out and a token in, both under the wallet's owner, is a buy, whoever
 *     signed. A Token-2022 mint with a permanent delegate lets its creator move it out of any holder's account, so an
 *     attacker who first sent the wallet some of their own token can, in one transaction the wallet never signs, take
 *     it back and send the wallet a little of coin B: the tracker reports the wallet buying B.
 *
 * Either way every follower who copies that wallet automatically has their budget buy the attacker's chosen coin at the
 * attacker's chosen moment. SAFE expectation: a trade in a transaction the followed wallet neither sent nor signed is
 * not reported as that wallet's buy.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const T = n => '0x' + n.toString(16).padStart(40, '0');
const TRANSFER = ethers.id('Transfer(address,address,uint256)');
const pad = a => '0x' + a.slice(2).padStart(64, '0');
let idx = 0;
const log = (tx, token, from, to, amount, block = 100) => ({ address: token, transactionHash: tx, logIndex: '0x' + (idx++).toString(16), blockNumber: '0x' + block.toString(16), topics: [TRANSFER, pad(from), pad(to)], data: ethers.toBeHex(amount, 32) });
const H = n => '0x' + n.toString(16).padStart(64, '0');

test('TS-1 (EVM): a fake Transfer from the followed wallet plus 1 wei of a coin in is not the wallet\'s buy', async () => {
  require('../src/config/env').databaseUrl = '';
  const { tradesIn } = require('../src/services/walletTracker');
  const FOLLOWED = T(0xaa01); // a popular wallet many users copy automatically
  const ATTACKER = T(0xbad1);
  const FAKE = T(0xfa4e); // the attacker's contract: emits Transfer(FOLLOWED -> ATTACKER, 1e24) and moves nothing
  const COIN = T(0xc011); // a real coin the attacker wants the copiers to buy (they hold some, and give the wallet 1 wei)
  // The transaction is the attacker's own: it was sent from ATTACKER, not from the followed wallet.
  const txOf = async () => ({ from: ATTACKER, to: FAKE, value: '0x0' });
  const receiptOf = async () => ({ from: ATTACKER, to: FAKE, logs: [] });
  const logs = [log(H(1), FAKE, FOLLOWED, ATTACKER, 10n ** 24n), log(H(1), COIN, ATTACKER, FOLLOWED, 1n)];
  const got = await tradesIn('base', logs, new Set([FOLLOWED]), txOf, receiptOf);
  const buys = got.filter(t => t.side === 'buy' && t.wallet === FOLLOWED);
  assert.deepEqual(buys.map(t => [t.token, t.amount]), [], 'a transaction the followed wallet never sent is reported as its buy of the attacker\'s coin');
});

test('TS-1 (Solana): a permanent-delegate pull of one token and a gift of another is not the wallet\'s buy', () => {
  const st = require('../src/services/solanaTracker');
  const W = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'; // the followed wallet
  const ATTACKER = '8sNW9oXSdyMZSHHRrRwnXGgS7WhW1gMTFSuUWhMkMvD5'; // the only signer and fee payer
  const BAIT = 'Ce9JBbxPQx2cAJjhFi9NEkmqGJGTVFBTHmYSGFTwpump'; // the attacker's Token-2022 mint, its permanent delegate theirs
  const COIN = 'Cx3BiUwpVNYTN8QWFQXSBqHG2yKzYWg2PczbvYeDpump'; // the pump.fun coin the copiers are to buy
  const tx = {
    signature: 'forged', slot: '1', failed: false, keys: [ATTACKER, W], signers: [ATTACKER], fee: 5000n,
    // W's BAIT goes out (the delegate's transfer) and 1 unit of COIN comes in (the attacker's transfer, ATA made by them).
    balances: [{ owner: W, mint: BAIT, pre: 7_000_000n, post: 0n, decimals: 6 }, { owner: W, mint: COIN, pre: 0n, post: 1n, decimals: 6 }],
    lamports: [{ address: ATTACKER, pre: 10n ** 9n, post: 10n ** 9n - 2_044_280n }, { address: W, pre: 5n * 10n ** 9n, post: 5n * 10n ** 9n }],
  };
  const buys = st.tradesIn(tx, new Set([W])).filter(t => t.side === 'buy');
  assert.deepEqual(buys.map(t => t.token), [], 'a transaction the followed wallet never signed is reported as its buy of COIN');
});
