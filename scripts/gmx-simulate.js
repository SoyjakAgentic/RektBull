/**
 * Checks RektBull's GMX orders against GMX's live contracts on Arbitrum (docs/GMX.md, "Checked live"): confirms the
 * ExchangeRouter still holds its roles in GMX's RoleStore, builds an open (5× long on ETH, 20 USDC, with a take-profit
 * and a stop-loss) for a throwaway address, and runs that exact multicall with eth_call, giving the address ETH, USDC
 * and the allowance by state overrides. Nothing is signed or sent. Needs the network (not part of `npm test`):
 *
 *   node scripts/gmx-simulate.js [ui-fee-receiver]
 */
process.env.GMX_ENABLED = 'true';
if (process.argv[2]) process.env.GMX_UI_FEE_RECEIVER = process.argv[2];
const { ethers } = require('ethers');
const C = require('../src/gmx/constants');
const chain = require('../src/gmx/chain');
const markets = require('../src/gmx/markets');
const orders = require('../src/gmx/orders');
const rpc = require('../src/providers/rpc');

const coder = ethers.AbiCoder.defaultAbiCoder();
const name = s => ethers.keccak256(coder.encode(['string'], [s]));
const word = v => '0x' + v.toString(16).padStart(64, '0'); // a storage word
const hex = v => '0x' + v.toString(16); // a quantity

(async () => {
  // 1. The ExchangeRouter is still one of GMX's controllers and router plugins.
  const roles = new ethers.Interface(['function getRoleMembers(bytes32 roleKey, uint256 start, uint256 end) view returns (address[])']);
  for (const role of ['CONTROLLER', 'ROUTER_PLUGIN']) {
    const raw = await rpc.evmRpc(C.CHAIN, 'eth_call', [{ to: C.ADDRESSES.roleStore, data: roles.encodeFunctionData('getRoleMembers', [name(role), 0, 500]) }, 'latest']);
    const members = roles.decodeFunctionResult('getRoleMembers', raw)[0].map(a => a.toLowerCase());
    if (!members.includes(C.ADDRESSES.exchangeRouter)) throw new Error(`the ExchangeRouter no longer holds ${role}: GMX has moved to a new router (update src/gmx/constants.js)`);
    console.log(`✔ ExchangeRouter holds ${role}`);
  }

  // 2. An open built by RektBull's code, run against GMX's contracts.
  const eth = (await markets.read({ fresh: true })).find(m => m.symbol === 'ETH' && m.long_token === C.ADDRESSES.weth);
  if (!eth) throw new Error('no ETH/USD [WETH-USDC] market in GMX\'s API');
  const wallet = ethers.Wallet.createRandom().address.toLowerCase();
  chain.wallet = async () => ({ usdc: 100n * 10n ** 6n, allowance: 100n * 10n ** 6n, eth: 10n ** 18n });
  const prep = await orders.open(wallet, { market: eth.market, side: 'long', collateral: '20', leverage: 5, take_profit: String(Math.round(eth.price * 1.2)), stop_loss: String(Math.round(eth.price * 0.9)) });
  console.log(prep.summary);
  // FiatTokenV2_2: balances at slot 9, allowances at slot 10.
  const slot = (k, p) => ethers.keccak256(coder.encode(['address', 'uint256'], [k, p]));
  const allowance = ethers.keccak256(coder.encode(['address', 'bytes32'], [C.ADDRESSES.router, slot(wallet, 10)]));
  const overrides = { [wallet]: { balance: hex(10n ** 18n) }, [C.ADDRESSES.usdc]: { stateDiff: { [slot(wallet, 9)]: word(100n * 10n ** 6n), [allowance]: word(100n * 10n ** 6n) } } };
  const call = prep.calls.at(-1);
  const gasPrice = BigInt(await rpc.evmRpc(C.CHAIN, 'eth_gasPrice', [])) * 2n;
  const out = await rpc.evmRpc(C.CHAIN, 'eth_call', [{ from: wallet, to: call.to, data: call.data, value: call.value, gasPrice: hex(gasPrice) }, 'latest', overrides]);
  const keys = C.EXCHANGE_ROUTER.decodeFunctionResult('multicall', out)[0].filter(r => r.length === 66);
  if (keys.length !== 3) throw new Error(`expected three orders, GMX made ${keys.length}`);
  console.log('✔ GMX created the open, its take-profit and its stop-loss:', keys);
  process.exit(0);
})().catch(err => { console.error('✘', err.message, err.data || ''); process.exit(1); });
