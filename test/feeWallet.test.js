/**
 * The fee wallet guard (trade/feeWallet.js): an ordinary account (a Ledger) is ready on every chain; a contract
 * wallet (a Safe) only where it's deployed. A buy where it isn't is refused, saying why; a sale goes through without
 * the fee (a way out is never blocked); and LI.FI, which pays the fee onchain, isn't used from that chain.
 */
const test = require('node:test');
const assert = require('node:assert');

const FEE = '0x' + 'fe'.repeat(20);
const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { JWT_SECRET: 'test', SWAP_FEE_WALLET_EVM: FEE, TRADING_ENABLED: 'true', ZEROEX_API_KEY: 'test', DATABASE_URL: DB || '' });
const { ethers } = require('ethers');
const env = require('../src/config/env');
const rpc = require('../src/providers/rpc');
const fw = require('../src/trade/feeWallet');

// Stand-in chains: what eth_getCode answers for the fee wallet on each, or an Error for a chain that can't be read.
let code = {};
const reads = [];
const realRpc = rpc.evmRpc;
rpc.evmRpc = async (chain, method, params) => {
  if (method === 'eth_getCode') {
    reads.push(chain);
    const c = code[chain];
    if (c instanceof Error) throw c;
    return c || '0x';
  }
  if (method === 'eth_call' && require('./helpers/agentToken').isAgentCall(params[0].data)) throw require('./helpers/agentToken').reverted(); // a plain token
  if (method === 'eth_call') return ethers.toBeHex(5n * 10n ** 18n, 32); // a token balance, for a sale
  throw new Error(`unexpected RPC ${method}`);
};
test.after(() => { rpc.evmRpc = realRpc; });
const SAFE_CODE = '0x608060405273ffffffffffffffffffffffffffffffffffffffff600054167fa619486e';

test('an ordinary account is ready on every chain; no fee wallet means no fee', async () => {
  fw.reset(); code = {};
  const s = await fw.status('monad');
  assert.deepEqual([s.ready, s.kind], [true, 'account']);
  assert.ok(reads.length >= 12, 'every Trade desk chain was read once');
  const n = reads.length;
  await fw.status('base');
  assert.equal(reads.length, n, 'kept for 10 minutes: nothing read again');
  // An EIP-7702 delegation is code on an ordinary account: still an account.
  fw.reset(); code = { base: '0xef0100' + 'ab'.repeat(20) };
  assert.equal((await fw.status('monad')).kind, 'account');
  const saved = env.swapFeeWalletEvm;
  env.swapFeeWalletEvm = '';
  assert.deepEqual([(await fw.status('base')).ready, (await fw.status('base')).kind], [true, 'none']);
  env.swapFeeWalletEvm = saved;
});

test('a Safe is ready only where it is deployed; a chain that can\'t be read isn\'t assumed ready', async () => {
  fw.reset(); code = { base: SAFE_CODE, bsc: SAFE_CODE };
  const here = await fw.status('base');
  assert.deepEqual([here.ready, here.kind], [true, 'contract']);
  const there = await fw.status('monad');
  assert.equal(there.ready, false);
  assert.match(there.detail, /a contract \(on base, bsc\) that isn't deployed on monad yet/);

  fw.reset(); code = { base: SAFE_CODE, monad: new Error('timeout') };
  const unknown = await fw.status('monad');
  assert.equal(unknown.ready, false);
  assert.match(unknown.detail, /whether it's deployed on monad couldn't be read just now \(timeout\)/);

  // Seen as a contract once, it stays one: every read failing later can't make it an ordinary account.
  fw.reset(); code = { base: SAFE_CODE };
  await fw.status('base');
  for (const k of Object.keys(require('../src/trade/chains').TRADE_CHAINS)) code[k] = new Error('down');
  const seenBefore = await fw.status('monad');
  assert.equal(seenBefore.ready, false);
});

test('through the trade path: a buy on a chain without the Safe is refused; a sale goes through without the fee; LI.FI isn\'t used from there', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  const wallet = '0x' + '11'.repeat(20);
  const { rows: [a] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id', [wallet]);
  const AH = '0x0000000000001ff3684f28c67538d4d072c22734';
  const TOKEN = '0x' + '7a'.repeat(20);
  const asked = [];
  require('./helpers/zeroexQuotes').install(); // 0x's firm quotes are read back (TD-1): placeholder transactions get 0x's real shape
  require('../src/trade/zeroex').setTransport(async (path, params) => {
    asked.push(params);
    // Buying the token: 1,000 of it; selling it back: 98% of what was paid (a 2% round trip).
    const selling = params.sellToken.toLowerCase() === TOKEN;
    const out = selling ? String(49n * 10n ** 6n) : String(1000n * 10n ** 18n);
    return { liquidityAvailable: true, sellAmount: params.sellAmount, buyAmount: out, minBuyAmount: out, transaction: { to: AH, data: '0xdeadbeef', value: '0', gas: '200000' } };
  });
  require('../src/services/dueDiligence').quickCheck = async () => ({ verdict: 'low', flags: [] });
  require('../src/services/launches').forTrade = async () => ({ young: false, risk: 'ok', detail: 'old (test)' });
  const rules = require('../src/trade/rules');

  fw.reset(); code = { base: SAFE_CODE }; // the Safe is on Base, not yet on Monad
  await assert.rejects(rules.prepare({ accountId: a.id, wallet, chain: 'monad', side: 'buy', token: TOKEN, base: 'USDC', amountUsd: 50 }),
    e => e.isTradeBlocked && /isn't deployed on monad yet, so buys on Monad are paused until it is: no fee is sent to an address RektBull can't spend from\. Sales still work\./.test(e.message));
  assert.equal(asked.length, 0, 'nothing quoted for the refused buy');

  const sale = await rules.prepare({ accountId: a.id, wallet, chain: 'monad', side: 'sell', token: TOKEN, base: 'USDC', sellFraction: 1 });
  assert.equal(asked.at(-1).swapFeeRecipient, undefined, 'the sale is quoted without RektBull\'s fee');
  assert.ok(sale.checks.some(c => c.check === 'fee_wallet' && /this sale carries no RektBull fee/.test(c.detail) && c.source));

  // On Base, where the Safe is deployed: the fee goes to it as usual.
  await rules.prepare({ accountId: a.id, wallet, chain: 'base', side: 'buy', token: TOKEN, base: 'USDC', amountUsd: 50 });
  assert.equal(asked.find(p => p.swapFeeRecipient)?.swapFeeRecipient, FEE);

  // Cross-chain: LI.FI pays its fee on the chain the swap starts from, so it isn't used from Monad.
  const xc = require('../src/trade/crosschain');
  require('../src/providers/lifi').setTransport(async () => { throw new Error('LI.FI should not be asked'); });
  require('../src/providers/relay').setTransport(async () => { throw new Error('Relay off (test)'); });
  env.relayApiKey = 'test';
  await assert.rejects(xc.quote({ id: a.id, wallet }, { from_chain: 'polygon', to_chain: 'base', from_token: 'USDC', to_token: 'USDC', amount: '10' }),
    /LI.FI: RektBull's fee wallet is a contract \(on base\) that isn't deployed on polygon yet, so LI.FI isn't used from Polygon until it is/);
});
