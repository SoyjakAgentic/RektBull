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
  // A new follower now: the snapshot covers xyz, so what the trader opened there meanwhile would be copied to them once
  // it's read, though they held it before the follow. The follow waits for xyz.
  const auto = require('../src/hyperliquid/auto');
  const activeGrant = auto.activeGrant;
  const whyOff = auto.whyOff;
  auto.activeGrant = async () => ({ max_trade_usd: 500, max_leverage: 5 });
  auto.whyOff = () => null; // (switched on, with no KMS here)
  t.after(() => { auto.activeGrant = activeGrant; auto.whyOff = whyOff; });
  const { rows: [other] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [ethers.Wallet.createRandom().address.toLowerCase()]);
  serve();
  await assert.rejects(copy.follow(other, { leader, trade_usd: 100, max_leverage: 2, stop_loss_pct: 5 }),
    e => { assert.match(e.message, /positions on xyz couldn't be read just now/); assert.equal(e.status, 503); return true; });
  assert.equal((await db.query('SELECT count(*)::int AS n FROM hl_copy_follows WHERE account_id = $1', [other.id])).rows[0].n, 0, 'nothing set up');
  auto.activeGrant = activeGrant; auto.whyOff = whyOff;
  serve();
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

  // The trader opens SOL, and someone follows them before the next read: the shared snapshot hasn't caught up, but SOL
  // was held when they followed, so it isn't copied to them (it is to the earlier follower: copying is paused here, so
  // that's a "skipped" row with the pause's reason).
  held[''] = [pos('BTC', 1, 65000), pos('ETH', 2, 1800), pos('SOL', 10, 150)];
  serve();
  auto.activeGrant = async () => ({ max_trade_usd: 500, max_leverage: 5 });
  auto.whyOff = () => null;
  const { rows: [late] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [ethers.Wallet.createRandom().address.toLowerCase()]);
  const lf = await copy.follow(late, { leader, trade_usd: 100, max_leverage: 2, stop_loss_pct: 5 });
  auto.activeGrant = activeGrant; auto.whyOff = whyOff;
  assert.ok(lf.not_copied.includes('long SOL'));
  serve();
  await copy.watch(leader);
  const sol = (await db.query(`SELECT f.account_id, t.reason FROM hl_copy_trades t JOIN hl_copy_follows f ON f.id = t.follow_id WHERE t.coin = 'SOL'`)).rows;
  assert.equal(sol.length, 2);
  assert.match(sol.find(r => r.account_id === late.id).reason, /held this when you started copying them/);
  assert.match(sol.find(r => r.account_id === acct.id).reason, /paused/);
  const baseline = async id => (await db.query('SELECT baseline FROM hl_copy_follows WHERE account_id = $1', [id])).rows[0].baseline;
  assert.deepEqual(await baseline(late.id), [], 'that read started after the follow and covered everything: the snapshot holds it now');

  const rows = async coin => (await db.query(`SELECT f.account_id, t.reason FROM hl_copy_trades t JOIN hl_copy_follows f ON f.id = t.follow_id WHERE t.coin = $1`, [coin])).rows;
  const followNow = async () => {
    auto.activeGrant = async () => ({ max_trade_usd: 500, max_leverage: 5 });
    auto.whyOff = () => null;
    try {
      const { rows: [a] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [ethers.Wallet.createRandom().address.toLowerCase()]);
      await copy.follow(a, { leader, trade_usd: 100, max_leverage: 2, stop_loss_pct: 5 });
      return a;
    } finally { auto.activeGrant = activeGrant; auto.whyOff = whyOff; }
  };

  // A read that started before a follow but was saved after it: the trader opens AVAX while it's in flight, and someone
  // follows. The snapshot saved then lacks AVAX though it's newer than the follow; AVAX still isn't copied to them.
  let during = null;
  const plain = () => held[''];
  hl._reset();
  hl.setTransport(async (_p, body) => {
    if (body.type === 'clearinghouseState' && !body.dex && during) {
      const answer = { marginSummary: { accountValue: '1000' }, assetPositions: [...plain()] }; // read before the follow
      const d = during; during = null;
      await d();
      return answer;
    }
    if (body.type === 'clearinghouseState') return { marginSummary: { accountValue: '1000' }, assetPositions: held[body.dex || ''] || [] };
    return { perpDexs: [null, { name: 'xyz', fullName: 'XYZ', deployer: '0x1' }], metaAndAssetCtxs: meta }[body.type];
  });
  let racer;
  during = async () => {
    held[''] = [...held[''], pos('AVAX', 5, 30)];
    serve();
    racer = await followNow();
  };
  await copy.watch(leader);
  assert.ok(racer, 'followed while the read was in flight');
  assert.ok(!(await snapshot()).includes('AVAX'), 'saved without AVAX, after the follow');
  assert.ok((await baseline(racer.id)).includes('long AVAX'), 'kept: that read started before the follow');
  serve();
  await copy.watch(leader);
  let avax = await rows('AVAX');
  assert.match(avax.find(r => r.account_id === racer.id).reason, /held this when you started copying them/);
  assert.match(avax.find(r => r.account_id === acct.id).reason, /paused/);
  assert.deepEqual(await baseline(racer.id), []);

  // The trader opens AMD on xyz and someone follows; then xyz can't be read for a pass. AMD stays in their baseline
  // until a read covers xyz, and isn't copied to them then.
  held.xyz = [pos('xyz:TSLA', 1, 250), pos('xyz:AMD', 3, 160)];
  serve();
  const amdFollower = await followNow();
  meta = [];
  serve();
  await copy.watch(leader);
  assert.deepEqual(await baseline(amdFollower.id), ['long xyz:TSLA', 'long xyz:AMD'], 'xyz unread: its entries stay; the native ones are dropped');
  meta = XYZ_META;
  serve();
  await copy.watch(leader);
  const amd = await rows('xyz:AMD');
  assert.match(amd.find(r => r.account_id === amdFollower.id).reason, /held this when you started copying them/);
  assert.match(amd.find(r => r.account_id === acct.id).reason, /paused/);
  assert.deepEqual(await baseline(amdFollower.id), []);

  // Once dropped from the baseline, a reopen is copied like any open: the trader closes AVAX, then opens it again.
  held[''] = held[''].filter(p => p.position.coin !== 'AVAX');
  serve();
  await copy.watch(leader);
  held[''] = [...held[''], pos('AVAX', 5, 31)];
  serve();
  await copy.watch(leader);
  avax = await rows('AVAX');
  assert.equal(avax.filter(r => r.account_id === racer.id && /paused/.test(r.reason)).length, 1, 'the reopen reaches them (paused here)');

  // A follow while a dex the snapshot doesn't cover yet can't be read: allowed, with the whole dex as its starting point.
  // The watcher's first read of xyz, taken before the trader opened META (before the follow), is published after the
  // follow: META, missing from both that snapshot and the follow's own read, still isn't copied to them.
  await db.query(`UPDATE hl_copy_leaders SET read_dexes = '{}' WHERE leader = $1`, [leader]);
  await db.query(`DELETE FROM hl_copy_leader_positions WHERE leader = $1 AND coin LIKE 'xyz:%'`, [leader]);
  const sample = held.xyz.map(p => p.position);
  held.xyz = [...held.xyz, pos('xyz:META', 4, 600)];
  meta = [];
  serve();
  const blindFollower = await followNow();
  assert.deepEqual(await baseline(blindFollower.id).then(b => b.filter(x => x.startsWith('*'))), ['* xyz']);
  for (const p of sample) {
    await db.query(`INSERT INTO hl_copy_leader_positions (leader, coin, side, size, entry_px, leverage) VALUES ($1, $2, 'long', $3, $4, 1)`, [leader, p.coin, Math.abs(Number(p.szi)), p.entryPx]);
  }
  await db.query(`UPDATE hl_copy_leaders SET read_dexes = '{xyz}', read_at = now() WHERE leader = $1`, [leader]);
  meta = XYZ_META;
  serve();
  await copy.watch(leader);
  const metaRows = await rows('xyz:META');
  assert.match(metaRows.find(r => r.account_id === blindFollower.id).reason, /held this when you started copying them/);
  assert.match(metaRows.find(r => r.account_id === acct.id).reason, /paused/);
  assert.deepEqual(await baseline(blindFollower.id), [], 'xyz read since the follow: its starting point is in the snapshot now');
});
