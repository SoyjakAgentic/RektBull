/**
 * Copy trading's reads of a trader's HIP-3 positions (hyperliquid/copy.js watch), against Postgres
 * (TEST_DATABASE_URL) and a stand-in Hyperliquid:
 *   - a dex the trader's snapshot didn't cover before (read for the first time) is a starting point: never copied;
 *   - a dex the last read covered and this one couldn't (malformed metadata) keeps its snapshot: never taken as closed,
 *     and Hyperliquid's own perps are still copied meanwhile;
 *   - a dex's metadata without its margin token is a failed read, never "margined in another token".
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', DATABASE_URL: DB || '', HL_ENABLED: 'true', HL_NETWORK: 'testnet', HL_AUTO_ENABLED: 'true',
  HL_COPY_ENABLED: 'true', HL_HIP3_DEXES: 'xyz', HL_AUTO_HIP3_DEXES: 'xyz', HL_WEIGHT_PER_MINUTE: '100000',
});
const hl = require('../src/providers/hyperliquid');
const markets = require('../src/hyperliquid/markets');
const copy = require('../src/hyperliquid/copy');

const pos = (coin, szi, entryPx) => ({ type: 'oneWay', position: { coin, szi: String(szi), entryPx: String(entryPx), positionValue: String(Math.abs(szi * entryPx)), unrealizedPnl: '0', liquidationPx: null, marginUsed: '1', leverage: { type: 'isolated', value: 3 }, maxLeverage: 20, cumFunding: { sinceOpen: '0' } } });
const XYZ_META = [{ universe: [{ name: 'xyz:NVDA', szDecimals: 3, maxLeverage: 10 }], collateralToken: 0 }, [{ markPx: '180', oraclePx: '180', openInterest: '1000', dayNtlVlm: '1000000', funding: '0', prevDayPx: '180' }]];

test('markets: a HIP-3 dex whose metadata is malformed couldn\'t be read; it isn\'t "margined in another token"', async t => {
  t.after(() => hl._reset());
  let meta;
  for (const bad of [[], [{ universe: [] }], [{ universe: [], collateralToken: 0 }], null, [{ collateralToken: 0 }, []]]) {
    meta = bad;
    hl._reset();
    hl.setTransport(async (_p, body) => ({ perpDexs: [null, { name: 'xyz', fullName: 'XYZ', deployer: '0x1' }], metaAndAssetCtxs: meta }[body.type]));
    const [d] = (await markets.hip3({ ms: 0 })).dexes;
    assert.equal(d.tradable, false, JSON.stringify(bad));
    assert.match(d.why, /couldn't be read/, JSON.stringify(bad));
  }
  meta = [{ universe: [], collateralToken: 360 }, []];
  hl._reset();
  hl.setTransport(async (_p, body) => ({ perpDexs: [null, { name: 'xyz', fullName: 'XYZ', deployer: '0x1' }], metaAndAssetCtxs: meta }[body.type]));
  assert.match((await markets.hip3({ ms: 0 })).dexes[0].why, /margin is in a token other than USDC/);
});

test('copy trading: a dex read for the first time isn\'t copied; one that couldn\'t be read keeps its snapshot', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  require('../src/admin/settings').reset();
  // Every copy is skipped while copying is paused: what watch() took as opened is then a "skipped" row to look at.
  await require('../src/admin/services').set('perps_copy', 'paused', { wallet: '0xadmin', reason: 'test' });
  const leader = ethers.Wallet.createRandom().address.toLowerCase();
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id', [ethers.Wallet.createRandom().address.toLowerCase()]);
  // A trader followed before HIP-3 dexes were read: a snapshot of Hyperliquid's own perps only (read_dexes NULL).
  await db.query(`INSERT INTO hl_copy_leaders (leader, read_at) VALUES ($1, now())`, [leader]);
  await db.query(`INSERT INTO hl_copy_leader_positions (leader, coin, side, size, entry_px, leverage) VALUES ($1, 'BTC', 'long', 1, 65000, 3)`, [leader]);
  await db.query(`INSERT INTO hl_copy_follows (id, account_id, leader, trade_usd, max_leverage, stop_loss_pct) VALUES ($1, $2, $3, 100, 3, 5)`, [crypto.randomUUID(), acct.id, leader]);

  const held = { '': [pos('BTC', 1, 65000)], xyz: [pos('xyz:NVDA', 2, 170)] };
  let meta = XYZ_META;
  const serve = () => { // a fresh stand-in each time: nothing cached from the last read
    hl._reset();
    hl.setTransport(async (_p, body) => {
      if (body.type === 'clearinghouseState') return { marginSummary: { accountValue: '1000' }, assetPositions: held[body.dex || ''] || [] };
      return { perpDexs: [null, { name: 'xyz', fullName: 'XYZ', deployer: '0x1' }], metaAndAssetCtxs: meta }[body.type];
    });
  };
  serve();
  const copied = async () => (await db.query(`SELECT coin, side FROM hl_copy_trades ORDER BY created_at`)).rows.map(r => `${r.side} ${r.coin}`);
  const snapshot = async () => (await db.query(`SELECT coin FROM hl_copy_leader_positions WHERE leader = $1 ORDER BY coin`, [leader])).rows.map(r => r.coin);
  const dexes = async () => (await db.query(`SELECT read_dexes FROM hl_copy_leaders WHERE leader = $1`, [leader])).rows[0].read_dexes;

  // xyz read for the first time: the NVDA long the trader already held is the starting point, not an open.
  await copy.watch(leader);
  assert.deepEqual(await copied(), []);
  assert.deepEqual(await snapshot(), ['BTC', 'xyz:NVDA']);
  assert.deepEqual(await dexes(), ['xyz']);

  // xyz's metadata comes back malformed: its positions aren't read, and the NVDA long isn't taken as closed (kept).
  meta = [];
  serve();
  const partial = await copy._positionsOf(leader);
  assert.deepEqual(partial.dexes, [], 'xyz not counted as read');
  assert.deepEqual(partial.unread, ['xyz'], 'named as unread (a follow tells the user)');
  // Meanwhile the trader opens ETH on Hyperliquid's own perps: copied, though xyz couldn't be read.
  held[''] = [pos('BTC', 1, 65000), pos('ETH', 2, 1800)];
  await copy.watch(leader);
  assert.deepEqual(await snapshot(), ['BTC', 'ETH', 'xyz:NVDA'], 'xyz\'s last snapshot is kept');
  assert.deepEqual(await copied(), ['long ETH']);

  // Read again: a new xyz open is copied now (xyz is covered), and the NVDA close is seen against the kept snapshot.
  meta = XYZ_META;
  serve();
  held.xyz = [pos('xyz:TSLA', 1, 250)];
  assert.deepEqual((await copy._positionsOf(leader)).unread, []);
  serve();
  await copy.watch(leader);
  assert.deepEqual(await copied(), ['long ETH', 'long xyz:TSLA']);
  assert.deepEqual(await snapshot(), ['BTC', 'ETH', 'xyz:TSLA']);
});
