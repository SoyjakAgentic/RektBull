/**
 * For tests whose 0x stand-in answers with a placeholder transaction: each firm quote's transaction is rebuilt as 0x's
 * own shape for the trade it was asked for (AllowanceHolder's exec lending exactly the amount sold to the Settler, whose
 * execute pays the taker at least the quote's minimum; zeroexCall.js), and 0x's registry is taken to name that Settler.
 * The trade service reads every firm quote back before the wallet is asked to sign it (src/trade/zeroex.js, checkSwap,
 * TD-1), so a placeholder is refused; tests of that refusal itself are in test/tradeZeroexCheck.test.js.
 */
const zeroexCall = require('./zeroexCall');
const { SETTLER } = zeroexCall;
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

function realQuotes(transport) {
  require('../../src/trade/zeroex').setSettlers(async () => [SETTLER]);
  return async (path, params, ...rest) => {
    const q = await transport(path, params, ...rest);
    if (!String(path).endsWith('/quote') || !q || !q.transaction) return q;
    const native = String(params.sellToken).toLowerCase() === NATIVE;
    const data = zeroexCall({
      taker: params.recipient || params.taker, sellToken: params.sellToken, sellAmount: params.sellAmount,
      buyToken: params.buyToken, minBuyAmount: q.minBuyAmount || q.buyAmount,
    });
    return { ...q, transaction: { ...q.transaction, data, value: native ? String(params.sellAmount) : '0' } };
  };
}

/**
 * Every transport this test file gives 0x from now on is wrapped by realQuotes: one line at the top of a test file
 * whose stand-ins answer with placeholder transactions.
 */
function install() {
  const zeroex = require('../../src/trade/zeroex');
  if (zeroex.setTransport.realQuotes) return;
  const set = zeroex.setTransport;
  zeroex.setTransport = Object.assign(fn => set(realQuotes(fn)), { realQuotes: true });
}

module.exports = { realQuotes, install, SETTLER };
