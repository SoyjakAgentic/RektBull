/**
 * Tests that prepare EVM trades don't read eleven public RPCs to learn the fee wallet is an ordinary account: this
 * stands in for trade/feeWallet.status. The guard itself is tested in test/feeWallet.test.js, against stand-in chains.
 */
module.exports = (kind = 'account') => {
  require('../../src/trade/feeWallet').status = async () => ({ ready: true, kind, detail: 'stand-in (test/helpers/feeWallet.js)' });
};
