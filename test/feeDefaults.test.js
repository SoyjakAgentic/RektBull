/** The fee rates RektBull charges when nothing overrides them (CLAUDE.md, docs/PAYMENTS.md): the owner's choices. */
const test = require('node:test');
const assert = require('node:assert/strict');

for (const k of ['HL_BUILDER_FEE_TENTHS_BPS', 'HL_PROPOSAL_FEE_TENTHS_BPS', 'HL_AUTO_FEE_TENTHS_BPS', 'HL_AUTO_PROFIT_CLOSE_FEE_TENTHS_BPS',
  'ASTER_BUILDER_FEE_RATE', 'ASTER_AUTO_FEE_RATE', 'ASTER_AUTO_PROFIT_CLOSE_FEE_RATE']) delete process.env[k];
const env = require('../src/config/env');

test('manual perps orders carry 0.025% by default; the trades RektBull decides 0.05% to open, 0.10% to close at a profit', () => {
  // Hyperliquid, in tenths of a basis point (the owner, 6 December 2026: 0.025%, level with Axiom's).
  assert.deepEqual([env.hlBuilderFeeTenthsBps, env.hlProposalFeeTenthsBps, env.hlAutoFeeTenthsBps, env.hlAutoProfitCloseFeeTenthsBps], [25, 50, 50, 100]);
  // Aster, as Aster takes it: a fraction of what fills.
  assert.deepEqual([env.asterBuilderFeeRate, env.asterAutoFeeRate, env.asterAutoProfitCloseFeeRate].map(Number), [0.00025, 0.0005, 0.001]);
});
