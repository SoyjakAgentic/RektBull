/**
 * What the Perps page shows, read from Hyperliquid's info API: the markets
 * (price, funding, open interest, volume), and one account's margin,
 * positions and open orders. Viewing is never blocked by region and needs no
 * approval: it's public data.
 *
 * Every answer names its source, and a part that couldn't be read says why
 * instead of being left out or guessed.
 */
const env = require('../config/env');
const hl = require('../providers/hyperliquid');

const num = v => (v === null || v === undefined || v === '' ? null : Number(v));
const isAddress = a => /^0x[0-9a-fA-F]{40}$/.test(String(a || ''));

/**
 * Why RektBull's automatic trading won't open a position in this market, or
 * null when it may. A thin market is where a stolen agent key could trade a
 * user's margin away to an accomplice, so automatic trading keeps to deep ones.
 */
/**
 * Why automatic trading wouldn't open in this market for a user who opted into nothing (the quick verdict of
 * hyperliquid/rules.js, from what the market list shows), or null. The full check runs before each order is signed.
 */
function autoRefusal(m) {
  const q = require('./rules').quick(m);
  if (q.closed) return q.closed;
  if (q.needs.includes('thin')) return `a thin market (open interest under $${env.hlAutoMinOpenInterestUsd.toLocaleString('en-US')} or 24-hour volume under $${env.hlAutoMinDayVolumeUsd.toLocaleString('en-US')}): only if you opt in to thin markets in your terms, on the Perps page`;
  return null;
}

/**
 * The market with its automatic-trading verdict: auto (opens for anyone with automatic trading), auto_closed (never,
 * and why) and auto_needs (the opt-ins it calls for, by its open interest and volume).
 */
function withAuto(m) {
  const q = require('./rules').quick(m);
  const refusal = autoRefusal(m);
  return { ...m, auto: refusal === null, auto_closed: q.closed, auto_needs: q.needs, ...(refusal ? { auto_refusal: refusal } : {}) };
}

function shape([meta, ctxs], dex = null) {
  if (!Array.isArray(meta?.universe) || !Array.isArray(ctxs)) throw new hl.HyperliquidError('Hyperliquid\'s market list came back in a shape RektBull doesn\'t know');
  return meta.universe.map((u, i) => {
    const c = ctxs[i] || {};
    const mark = num(c.markPx);
    const prev = num(c.prevDayPx);
    const m = {
      asset: dex ? hip3Asset(dex.index, i) : i, coin: u.name, sz_decimals: u.szDecimals, max_leverage: u.maxLeverage, only_isolated: !!u.onlyIsolated, delisted: !!u.isDelisted,
      mark_px: mark, oracle_px: num(c.oraclePx), mid_px: num(c.midPx), prev_day_px: prev,
      change_24h_pct: mark && prev ? Math.round((mark - prev) / prev * 10000) / 100 : null,
      funding_hourly_pct: c.funding === undefined ? null : Number(c.funding) * 100,
      open_interest: num(c.openInterest), open_interest_usd: mark !== null && c.openInterest !== undefined ? Math.round(Number(c.openInterest) * mark) : null,
      day_volume_usd: c.dayNtlVlm === undefined ? null : Math.round(Number(c.dayNtlVlm)),
    };
    if (dex) {
      // A HIP-3 market: its deployer runs it and sets its prices, and its fees carry the deployer's share
      // (Hyperliquid's fee formula: docs/HYPERLIQUID.md "HIP-3 markets"). Automatic trading opens on it only on a dex
      // reviewed for that (HL_AUTO_HIP3_DEXES), under the market rules (hyperliquid/rules.js).
      const scale = Number(u.deployerFeeScale ?? 0);
      const growth = u.growthMode === 'enabled';
      m.hip3 = {
        dex: dex.name, dex_name: dex.full_name, deployer: dex.deployer, growth_mode: growth, deployer_fee_scale: scale,
        fee_multiplier: Math.round(feeMultiplier(scale, growth) * 1000) / 1000,
      };
    }
    return withAuto(m);
  });
}

/** A HIP-3 market's asset id, as orders name it: 100000 + the dex's index × 10000 + the market's index in its dex. */
const hip3Asset = (dexIndex, i) => 100000 + dexIndex * 10000 + i;
/** Which dex an asset id belongs to: 0 for Hyperliquid's own perps, the HIP-3 dex's index otherwise; null for spot. */
const dexOfAsset = a => (a >= 100000 ? Math.floor((a - 100000) / 10000) : a < 10000 ? 0 : null);

/**
 * What a HIP-3 market's fees are, as a multiple of the usual (Hyperliquid's "Fee formula for developers"): the
 * deployer's share scales them (scale + 1 under 1, scale × 2 from 1), and growth mode cuts them by 90%.
 */
const feeMultiplier = (scale, growth) => (scale < 1 ? scale + 1 : scale * 2) * (growth ? 0.1 : 1);

const USDC_TOKEN = 0; // the collateral token index of a dex margined in USDC (spotMeta)
/** USDC as sendAsset names it ("name:tokenId"), per network (spotMeta, read 30 November 2026). */
const USDC_SEND = { mainnet: 'USDC:0x6d1e7cde53ba9467b783cb7c530ce054', testnet: 'USDC:0xeb62eee3685fc4c43992febcd9e75443' };

/**
 * The HIP-3 dexes RektBull lists (HL_HIP3_DEXES, reviewed one by one), read from Hyperliquid: { dexes, markets }.
 * A dex is traded only when it's margined in USDC, like Hyperliquid's own perps. Each part that couldn't be read
 * says why. Kept 10 seconds in this process (the markets) and 5 minutes in the shared cache (the dex list).
 */
async function hip3({ ms = 10000 } = {}) {
  const allowed = new Set(env.hlHip3Dexes);
  if (!allowed.size) return { dexes: [], markets: [] };
  const list = await hl.info({ type: 'perpDexs' }, { ttl: 300 });
  const dexes = [];
  (Array.isArray(list) ? list : []).forEach((d, index) => {
    if (!d || !index || !allowed.has(d.name)) return;
    dexes.push({ index, name: d.name, full_name: d.fullName || d.name, deployer: String(d.deployer || '').toLowerCase(), oracle_updater: d.oracleUpdater ? String(d.oracleUpdater).toLowerCase() : null });
  });
  const markets = [];
  await Promise.all(dexes.map(async d => {
    try {
      const answer = await hl.info({ type: 'metaAndAssetCtxs', dex: d.name }, { ms });
      // Only a well-formed answer says which token margins the dex: anything else is a failed read, never "not USDC".
      if (!Array.isArray(answer) || !Array.isArray(answer[0]?.universe) || !Array.isArray(answer[1]) || !Number.isInteger(answer[0].collateralToken)) {
        throw new Error('Hyperliquid answered without its markets and margin token');
      }
      if (answer[0].collateralToken !== USDC_TOKEN) {
        Object.assign(d, { tradable: false, why: 'its margin is in a token other than USDC, which RektBull doesn\'t trade yet' });
        return;
      }
      d.tradable = true;
      d.collateral = 'USDC';
      markets.push(...shape(answer, d));
    } catch (err) {
      Object.assign(d, { tradable: false, unread: true, why: `its markets couldn't be read: ${err.message}` });
    }
  }));
  return { dexes, markets, source: `${hl.SOURCE}: perpDexs and each dex's metaAndAssetCtxs` };
}

/** The HIP-3 dexes orders may name, by index, as the relay checks them: Map(index -> name). */
async function hip3Dexes() {
  const { dexes } = await hip3();
  return new Map(dexes.filter(d => d.tradable).map(d => [d.index, d.name]));
}

/** Every perp market on Hyperliquid's first perp dex, with its asset id (its index, as orders name it). */
async function markets({ ms = 3000 } = {}) {
  return shape(await hl.info({ type: 'metaAndAssetCtxs' }, { ms }));
}
async function market(coin, opts) {
  const m = String(coin).includes(':') ? (await hip3(opts)).markets.find(x => x.coin === coin) : (await markets(opts)).find(x => x.coin === coin);
  if (!m) throw Object.assign(new Error(`Hyperliquid has no perp market called ${coin}`), { status: 404 });
  return m;
}

function position(p) {
  const x = p.position;
  const size = Number(x.szi);
  return {
    coin: x.coin, side: size >= 0 ? 'long' : 'short', size: Math.abs(size), signed_size: x.szi, entry_px: num(x.entryPx), value_usd: num(x.positionValue),
    unrealized_pnl_usd: num(x.unrealizedPnl), return_on_equity_pct: x.returnOnEquity === undefined ? null : Math.round(Number(x.returnOnEquity) * 10000) / 100,
    liquidation_px: num(x.liquidationPx), margin_used_usd: num(x.marginUsed),
    leverage: x.leverage?.value ?? null, margin_mode: x.leverage?.type ?? null, max_leverage: x.maxLeverage ?? null,
    funding_since_open_usd: num(x.cumFunding?.sinceOpen),
  };
}
const order = o => ({
  coin: o.coin, oid: o.oid, side: o.side === 'B' ? 'buy' : 'sell', px: num(o.limitPx), size: num(o.sz), original_size: num(o.origSz),
  type: o.orderType || 'Limit', tif: o.tif || null, reduce_only: !!o.reduceOnly, trigger: !!o.isTrigger, trigger_px: o.isTrigger ? num(o.triggerPx) : null,
  trigger_condition: o.isTrigger ? o.triggerCondition : null, position_tpsl: !!o.isPositionTpsl, placed_at: o.timestamp,
});

/** One part of an answer: its value, or why it couldn't be read. */
async function part(fn) {
  try { return { ok: true, value: await fn() }; } catch (err) { return { ok: false, error: err.message }; }
}

/**
 * An account's margin, positions and open orders. `user` is the account's own
 * address (never an agent's: Hyperliquid answers empty for those).
 */
async function account(user, { ms = 4000 } = {}) {
  if (!isAddress(user)) throw Object.assign(new Error('user must be a wallet address (0x and 40 hex characters)'), { status: 400 });
  user = user.toLowerCase();
  const [state, orders, extra] = await Promise.all([
    part(() => hl.info({ type: 'clearinghouseState', user }, { ms })),
    part(() => hl.info({ type: 'frontendOpenOrders', user }, { ms: ms && Math.max(ms, 8000) })),
    // The HIP-3 dexes RektBull lists: each has its own margin, positions and orders.
    part(async () => {
      const { dexes } = await hip3({ ms: Math.max(ms, 10000) });
      return Promise.all(dexes.filter(d => d.tradable).map(async d => ({
        dex: d, state: await part(() => hl.info({ type: 'clearinghouseState', user, dex: d.name }, { ms })),
        orders: await part(() => hl.info({ type: 'frontendOpenOrders', user, dex: d.name }, { ms: ms && Math.max(ms, 8000) })),
      })));
    }),
  ]);
  const out = { user, network: hl.network(), source: hl.SOURCE };
  if (state.ok) {
    const s = state.value;
    Object.assign(out, {
      account_value_usd: num(s.marginSummary?.accountValue), margin_used_usd: num(s.marginSummary?.totalMarginUsed), position_value_usd: num(s.marginSummary?.totalNtlPos),
      withdrawable_usd: num(s.withdrawable), maintenance_margin_usd: num(s.crossMaintenanceMarginUsed),
      positions: (s.assetPositions || []).map(position), as_of: s.time || null,
    });
  } else out.positions_error = `Positions and margin couldn't be read: ${state.error}`;
  if (orders.ok) out.open_orders = (orders.value || []).map(order);
  else out.open_orders_error = `Open orders couldn't be read: ${orders.error}`;
  // HIP-3 dexes: their positions and orders join the lists (their coins name the dex, as in "xyz:TSLA"); each dex's
  // margin is shown on its own, since it's separate from the main account's.
  if (extra.ok) {
    out.dexes = [];
    for (const x of extra.value) {
      const d = { dex: x.dex.name, name: x.dex.full_name };
      if (x.state.ok) {
        const s = x.state.value;
        Object.assign(d, { account_value_usd: num(s.marginSummary?.accountValue), margin_used_usd: num(s.marginSummary?.totalMarginUsed), withdrawable_usd: num(s.withdrawable) });
        if (out.positions) out.positions.push(...(s.assetPositions || []).map(p => ({ ...position(p), dex: x.dex.name })));
      } else d.error = `Its margin and positions couldn't be read: ${x.state.error}`;
      if (x.orders.ok && out.open_orders) out.open_orders.push(...(x.orders.value || []).map(o => ({ ...order(o), dex: x.dex.name })));
      else if (!x.orders.ok) d.orders_error = `Its open orders couldn't be read: ${x.orders.error}`;
      out.dexes.push(d);
    }
  } else out.dexes_error = `The HIP-3 markets couldn't be read: ${extra.error}`;
  return out;
}

/**
 * What the account has approved: its agent wallets (name, address, expiry)
 * and the most RektBull's builder address may charge on a fill.
 */
async function approvals(user, { ms = 5000 } = {}) {
  if (!isAddress(user)) throw Object.assign(new Error('user must be a wallet address (0x and 40 hex characters)'), { status: 400 });
  user = user.toLowerCase();
  const builder = env.hlBuilderAddress;
  const [agents, fee] = await Promise.all([
    part(() => hl.info({ type: 'extraAgents', user }, { ms })),
    builder ? part(() => hl.info({ type: 'maxBuilderFee', user, builder }, { ms })) : null,
  ]);
  const out = { user, network: hl.network(), source: hl.SOURCE };
  if (agents.ok) out.agents = (agents.value || []).map(a => ({ name: a.name, address: String(a.address).toLowerCase(), valid_until: a.validUntil ?? null }));
  else out.agents_error = `Approved agents couldn't be read: ${agents.error}`;
  if (!builder) out.builder_fee = { set: false, note: 'RektBull has no builder address set, so orders carry no RektBull fee.' };
  else if (fee.ok) {
    const approved = Number(fee.value) || 0;
    const proposal = Math.max(env.hlProposalFeeTenthsBps, env.hlBuilderFeeTenthsBps);
    const auto = Math.max(env.hlAutoFeeTenthsBps, env.hlAutoProfitCloseFeeTenthsBps, env.hlBuilderFeeTenthsBps); // what RektBull-decided orders need
    out.builder_fee = { set: true, builder, approved_tenths_bps: approved, needed_tenths_bps: env.hlBuilderFeeTenthsBps, approved: approved >= env.hlBuilderFeeTenthsBps, proposal_tenths_bps: proposal, proposal_approved: approved >= proposal,
      auto_tenths_bps: auto, auto_approved: approved >= auto };
  }
  else out.builder_fee = { set: true, builder, error: `The builder fee approval couldn't be read: ${fee.error}` };
  return out;
}

module.exports = { markets, market, account, approvals, shape, position, order, autoRefusal, isAddress, hip3, hip3Dexes, hip3Asset, dexOfAsset, feeMultiplier, USDC_SEND };
