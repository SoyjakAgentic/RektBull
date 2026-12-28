/**
 * One Aster key per grant (aster/agentKeys.js), made and kept sealed by the signing service (signer/keystore.js, venue
 * 'aster'), and what the signing service signs with it (signer/aster.js), against Postgres (TEST_DATABASE_URL), a
 * stand-in KMS and a stand-in Aster:
 *   - who may ask for a key, how often, and how many may be open (counted with Hyperliquid's);
 *   - the trade service learns only a key's address; the key itself is only sealed, in the signing service's schema;
 *   - keys are shredded once their grant ends, or after 24 hours unapproved, and sign nothing after;
 *   - the owner's reshred covers Aster's keys too;
 *   - the signing service signs only what the user's terms and its own reads allow, and logs every signature first.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const { fakeKms, WRAP_KEY } = require('./helpers/fakeKms');
const asterKeys = require('./helpers/asterKeys');

const DB = process.env.TEST_DATABASE_URL;
const IPS = '203.0.113.7';
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', PUBLIC_URL: 'https://rektbull.test', DATABASE_URL: DB || '',
  ASTER_ENABLED: 'true', ASTER_AUTO_ENABLED: 'true', ASTER_AGENT_IP_WHITELIST: IPS, KMS_AGENT_WRAP_KEY: WRAP_KEY,
  HL_AGENT_KEYS_PER_ACCOUNT_DAY: '2', HL_AGENT_KEYS_MAX: '3',
});
const A = require('../public/aster-core.js');
const keys = require('../src/aster/agentKeys');
const skip = !DB && 'set TEST_DATABASE_URL to run';
const DAY = 86400000;
const form = s => Object.fromEntries(String(s || '').split('&').filter(Boolean).map(p => [p.slice(0, p.indexOf('=')), decodeURIComponent(p.slice(p.indexOf('=') + 1))]));

async function setup(t) {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  require('../src/admin/settings').reset();
  const ledger = await require('./helpers/hlSigner').freshLedger(t);
  const kms = fakeKms();
  require('../src/signer/keystore').setClientForTests(kms);
  t.after(() => require('../src/signer/keystore').setClientForTests(null));
  // The stand-in Aster: one deep market and one thin one; the keys each account approved; everything sent.
  const s = { db, ledger, kms, sent: [], approved: {}, positions: {}, mark: 65000, refuseNext: null, slow: 0, orders: {}, loseNext: false, absent: new Set() };
  const aster = require('../src/providers/aster');
  aster._reset();
  aster.setTransport(async ({ method, path, query, body }) => {
    const ok = data => ({ status: 200, data });
    const sym = (symbol, base) => ({ symbol, baseAsset: base, quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING', filters: [{ filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' }, { filterType: 'MARKET_LOT_SIZE', stepSize: '0.001' }, { filterType: 'PRICE_FILTER', tickSize: '0.1' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] });
    if (path === '/fapi/v3/exchangeInfo') return ok({ symbols: [sym('BTCUSDT', 'BTC'), sym('THINUSDT', 'THIN')] });
    if (path === '/fapi/v3/ticker/24hr') return ok([{ symbol: 'BTCUSDT', quoteVolume: '900000000' }, { symbol: 'THINUSDT', quoteVolume: '1000' }]);
    if (path === '/fapi/v3/premiumIndex') return ok([{ symbol: 'BTCUSDT', markPrice: String(s.mark), indexPrice: String(s.mark) }, { symbol: 'THINUSDT', markPrice: '1', indexPrice: '1' }]);
    const p = form(query || body);
    s.sent.push({ method, path, p });
    const a = asterKeys.agents(s.approved, { method, path, p });
    if (a) return a;
    if (path === '/fapi/v3/positionRisk') return ok(Object.values(s.positions).filter(x => !p.symbol || x.symbol === p.symbol));
    if (path === '/fapi/v3/order' && method === 'POST' && s.refuseNext) { const r = s.refuseNext; s.refuseNext = null; return { status: 400, data: r }; }
    // As Aster does: a client order id an open order already holds is refused.
    const dup = path === '/fapi/v3/order' && method === 'POST' && s.orders[p.newClientOrderId]?.status === 'NEW';
    if (dup && s.loseNext) { s.loseNext = false; return { status: 504, data: 'gateway timeout' }; }
    if (dup) return { status: 400, data: { code: -4116, msg: 'ClientOrderId is duplicated.' } };
    if (path === '/fapi/v3/order' && method === 'GET' && s.absent.has(p.origClientOrderId)) return { status: 400, data: { code: -2013, msg: 'Order does not exist.' } };
    if (path === '/fapi/v3/order' && method === 'GET' && s.refuseQuery?.[p.origClientOrderId]) return { status: 400, data: s.refuseQuery[p.origClientOrderId] }; // a refusal that isn't "no such order"
    if (path === '/fapi/v3/order' && method === 'GET' && !s.queried && s.orders[p.origClientOrderId]) return ok(s.orders[p.origClientOrderId]);
    if (path === '/fapi/v3/order' && method === 'GET') return ok({ orderId: 4242, clientOrderId: s.queried || p.origClientOrderId, symbol: p.symbol, status: 'FILLED', executedQty: '0.001', avgPrice: '65000' });
    if (path === '/fapi/v3/order' && method === 'POST') {
      const resting = /STOP|TAKE_PROFIT/.test(p.type);
      const o = { orderId: s.sent.length, clientOrderId: p.newClientOrderId, symbol: p.symbol, side: p.side, type: p.type, origType: p.type, origQty: p.quantity, price: p.price || '0', stopPrice: p.stopPrice || '0', time: Date.now(), status: resting ? 'NEW' : 'FILLED', executedQty: resting ? '0' : (p.quantity || '0'), avgPrice: resting ? '0' : (p.price || '0') };
      s.orders[p.newClientOrderId] = o;
      if (s.loseNext) { s.loseNext = false; return { status: 504, data: 'gateway timeout' }; }
      return ok(o);
    }
    if (path === '/fapi/v3/order' && method === 'DELETE') return ok({ orderId: Number(p.orderId) || 0, clientOrderId: p.origClientOrderId, status: 'CANCELED' });
    return ok({ code: 200, msg: 'success' });
  });
  return s;
}
async function account(db, withWallet = true) {
  const user = ethers.Wallet.createRandom();
  // Without an EVM wallet: a Solana-only account.
  const { rows: [a] } = withWallet
    ? await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [user.address.toLowerCase()])
    : await db.query('INSERT INTO accounts (solana_wallet) VALUES ($1) RETURNING id, wallet', [`So1${user.address.slice(2, 40)}`]);
  return { ...a, user };
}
const refused = code => err => { assert.equal(err.code, code, `${err.code}: ${err.message}`); return true; };

test('Aster keys: one per grant, made and sealed by the signing service, capped, and shredded when done', { skip }, async t => {
  const s = await setup(t);

  // Only for an account with an EVM wallet: it's the Aster account the key would trade for.
  await assert.rejects(keys.prepare(await account(s.db, false)), refused('no_wallet'));

  // Asked for: a request the trade service has the signing service make; offered again until approved.
  const a = await account(s.db);
  const first = await keys.prepare(a);
  assert.deepEqual([first.status, first.agent_address], ['requested', null]);
  assert.equal((await keys.prepare(a)).id, first.id, 'the open one, not a second');
  await keys.provision();
  const ready = await keys.current(a);
  assert.equal(ready.status, 'ready'); assert.match(ready.agent_address, /^0x[0-9a-f]{40}$/);
  assert.equal(s.kms.wrap.encrypts, 1, 'sealed once under the wrap key');
  assert.equal(await keys.isOurs(ready.agent_address), true);
  assert.equal(await keys.isOurs(ethers.Wallet.createRandom().address), false);
  // The trade service's record holds the address and never the key; the signing service's holds it only sealed.
  const { rows: cols } = await s.db.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'aster_agent_keys'`);
  assert.ok(!cols.some(c => /sealed|private|secret|wrap/.test(c.column_name)), 'no key material in the trade service\'s table');
  const { rows: [sealed] } = await s.ledger.query('SELECT venue, account_id, sealed, address FROM signer.agent_keys WHERE address = $1', [ready.agent_address]);
  assert.deepEqual([sealed.venue, sealed.account_id], ['aster', String(a.id)]);
  assert.ok(sealed.sealed.length > 32 && !sealed.sealed.toString('hex').includes(ready.agent_address.slice(2)), 'sealed');

  // Claimed once, by its own account only.
  const b = await account(s.db);
  assert.equal(await keys.claimable(b, ready.agent_address), false, 'not another account\'s');
  assert.equal(await keys.claimable(a, ready.agent_address), true);

  // Each account at most HL_AGENT_KEYS_PER_ACCOUNT_DAY (2) a day; keys left unapproved for 24 hours are shredded.
  await s.db.query(`UPDATE aster_agent_keys SET created_at = now() - interval '23 hours 59 minutes' WHERE id = $1`, [first.id]);
  await s.db.query(`UPDATE aster_agent_keys SET status = 'unused', ended_at = now() WHERE id = $1`, [first.id]);
  const second = await keys.prepare(a);
  assert.notEqual(second.id, first.id);
  await s.db.query(`UPDATE aster_agent_keys SET status = 'unused', ended_at = now() WHERE id = $1`, [second.id]);
  await assert.rejects(keys.prepare(a), refused('too_many_keys'));

  // At most HL_AGENT_KEYS_MAX (3) open at once, Hyperliquid's and Aster's together.
  const c = await account(s.db);
  await keys.prepare(b);
  await keys.prepare(c);
  await s.db.query(`INSERT INTO hl_agent_keys (id, account_id, key_id, status, storage) VALUES (gen_random_uuid(), $1, $2, 'requested', 'envelope')`, [a.id, `hl-agent-${'ab'.repeat(16)}`]);
  await assert.rejects(keys.prepare(await account(s.db)), refused('keys_full'));
  await s.db.query(`DELETE FROM hl_agent_keys`);
  // And Hyperliquid's requests count Aster's keys the same way (#247 review): with three Aster keys open, no fourth key.
  const { rows: [fill] } = await s.db.query(`INSERT INTO aster_agent_keys (id, account_id, key_id, status) VALUES (gen_random_uuid(), $1, $2, 'requested') RETURNING id`, [(await account(s.db)).id, `aster-agent-${'ef'.repeat(16)}`]);
  await assert.rejects(require('../src/hyperliquid/agentKeys').prepare(await account(s.db), { fundsUsd: 1000 }), refused('keys_full'));
  await s.db.query(`DELETE FROM aster_agent_keys WHERE id = $1`, [fill.id]);

  // Unapproved for 24 hours: unused, and shredded by the signing service; it signs nothing after.
  await keys.provision();
  const bKey = await keys.current(b);
  await s.db.query(`UPDATE aster_agent_keys SET created_at = now() - interval '25 hours' WHERE account_id = $1`, [b.id]);
  assert.equal(await keys.claimable(b, bKey.agent_address), false, 'past its 24 hours');
  await keys.retire();
  const { rows: [bRow] } = await s.db.query('SELECT status, disabled_at, key_id FROM aster_agent_keys WHERE account_id = $1', [b.id]);
  assert.equal(bRow.status, 'unused'); assert.ok(bRow.disabled_at);
  assert.equal((await s.ledger.query('SELECT sealed FROM signer.agent_keys WHERE key_id = $1', [bRow.key_id])).rows[0].sealed, null, 'shredded');
  await assert.rejects(require('../src/signer/keystore').live(bRow.key_id, bKey.agent_address, 'aster'), refused('agent_key_disabled'));
  // The account's own unused keys are shredded too; the second, never made, as an empty row: a make still on its way
  // then finds it shredded.
  // The second, never made, takes a place in the signing service's day like a make (which bounds what anyone can write
  // there), and the day is full (3 made): it waits, is tried again on later passes, and is shredded once there's room.
  assert.equal((await s.db.query('SELECT disabled_at FROM aster_agent_keys WHERE id = $1', [second.id])).rows[0].disabled_at, null, 'not yet');
  await s.ledger.query(`UPDATE signer.agent_keys SET created_at = created_at - interval '25 hours'`);
  await keys.retire();
  for (const id of [first.id, second.id]) {
    const { rows: [k] } = await s.db.query('SELECT key_id, disabled_at FROM aster_agent_keys WHERE id = $1', [id]);
    const { rows: [sk] } = await s.ledger.query('SELECT shredded_at, sealed FROM signer.agent_keys WHERE key_id = $1', [k.key_id]);
    assert.ok(k.disabled_at && sk?.shredded_at && sk.sealed === null, `shredded there too, made or not: ${JSON.stringify({ id, k, sk })}`);
  }

  // A grant's key ends with its grant: approved, revoked, shredded on the next pass.
  const g = await (async () => {
    const d = await account(s.db);
    s.approved = {};
    await s.db.query(`DELETE FROM aster_agent_keys WHERE account_id = $1`, [c.id]); // room under the cap
    return { d, grant: await asterKeys.grant(d, d.user, { limits: { max_trade_usd: 100, max_day_usd: 200, max_leverage: 3, markets: null }, ips: IPS }) };
  })();
  assert.equal(g.grant.status, 'active');
  await require('../src/aster/auto').revoke(g.d);
  await keys.retire();
  const { rows: [gRow] } = await s.db.query('SELECT status, disabled_at FROM aster_agent_keys WHERE grant_id = $1', [g.grant.id]);
  assert.equal(gRow.status, 'ended'); assert.ok(gRow.disabled_at);

  // After a restore of the signing service's database, the owner's reshred shreds Aster's ended keys again.
  await s.ledger.query(`UPDATE signer.agent_keys SET sealed = '\\x00', shredded_at = NULL, shred_reason = NULL WHERE key_id = $1`, [bRow.key_id]);
  const script = require('../scripts/hl-agent-keys');
  const back = await script.reshred('--yes', { url: DB, signerUrl: DB, log: () => {} });
  assert.ok(back.back.some(k => k.key_id === bRow.key_id), 'Aster\'s key is shredded again');
  assert.equal((await s.ledger.query('SELECT sealed FROM signer.agent_keys WHERE key_id = $1', [bRow.key_id])).rows[0].sealed, null);
  // And the owner's shred of one Aster key ends its grant in the trade service's ledger first.
  const e = await account(s.db);
  await s.db.query(`DELETE FROM aster_agent_keys WHERE status IN ('requested', 'ready')`); // room under the cap
  const eg = await asterKeys.grant(e, e.user, { limits: { max_trade_usd: 100, max_day_usd: 200, max_leverage: 3, markets: null }, ips: IPS });
  // A restore that keeps a granted key but loses its terms: reshred puts back the terms the user's wallet signed, as
  // the trade service recorded them, checked again, so the key can still close what it opened (#247 review).
  const agentE = eg.agent_address.toLowerCase();
  const { rows: [had] } = await s.ledger.query('SELECT issued_at, signature FROM signer.aster_terms WHERE agent = $1', [agentE]);
  assert.ok(had, 'the grant delivered its terms');
  await s.ledger.query('DELETE FROM signer.aster_terms WHERE agent = $1', [agentE]);
  const listed = await script.reshred(undefined, { url: DB, signerUrl: DB, log: () => {} });
  assert.deepEqual(listed.terms.map(x => x.agent), [agentE], 'listed first');
  assert.equal((await s.ledger.query('SELECT 1 FROM signer.aster_terms WHERE agent = $1', [agentE])).rows.length, 0, 'changed nothing');
  // Terms the trade service holds that don't check out against the wallet's signature aren't put back.
  const { rows: [saved] } = await s.db.query('SELECT terms FROM aster_auto_grants WHERE id = $1', [eg.id]);
  await s.db.query(`UPDATE aster_auto_grants SET terms = jsonb_set(terms, '{maxTradeUsd}', '100000') WHERE id = $1`, [eg.id]);
  assert.equal((await script.reshred('--yes', { url: DB, signerUrl: DB, log: () => {} })).terms.length, 0, 'a changed term is refused');
  await s.db.query('UPDATE aster_auto_grants SET terms = $2 WHERE id = $1', [eg.id, JSON.stringify(saved.terms)]);
  const put = await script.reshred('--yes', { url: DB, signerUrl: DB, log: () => {} });
  assert.equal(put.terms.length, 1);
  const { rows: [back2] } = await s.ledger.query('SELECT issued_at, signature FROM signer.aster_terms WHERE agent = $1', [agentE]);
  assert.equal(Number(back2.issued_at), Number(had.issued_at)); assert.equal(back2.signature, had.signature);
  assert.equal((await script.reshred('--yes', { url: DB, signerUrl: DB, log: () => {} })).terms.length, 0, 'only what is missing');
  await script.shred(eg.agent_address, '--yes', { url: DB, signerUrl: DB, log: () => {} });
  assert.equal((await s.db.query('SELECT status FROM aster_auto_grants WHERE id = $1', [eg.id])).rows[0].status, 'revoked');
  assert.equal((await s.db.query('SELECT status FROM aster_agent_keys WHERE grant_id = $1', [eg.id])).rows[0].status, 'ended');
});

test('an ended grant\'s Aster key only reads, for an hour at most, until its unknown orders are read back (#247 review)', { skip }, async t => {
  const s = await setup(t);
  const signer = require('../src/signer/aster');
  const signerClient = require('../src/signer/client');
  const auto = require('../src/aster/auto');
  const LIMITS = { max_trade_usd: 100, max_day_usd: 200, max_leverage: 3, markets: null };
  // Room for the keys this test makes (the file's cap of 3 is for the test above).
  const envMod = require('../src/config/env'); const max0 = envMod.hlAgentKeysMax;
  envMod.hlAgentKeysMax = 20; t.after(() => { envMod.hlAgentKeysMax = max0; });
  // A grant with an order whose answer was lost, then revoked.
  const ended = async () => {
    const d = await account(s.db);
    const g = await asterKeys.grant(d, d.user, { limits: LIMITS, ips: IPS });
    const { rows: [i] } = await s.db.query(
      `INSERT INTO aster_auto_intents (id, account_id, grant_id, symbol, side, size_usd, leverage, source, status, error, finished_at)
       VALUES (gen_random_uuid(), $1, $2, 'BTCUSDT', 'long', 50, 2, 'user', 'unknown', 'answer lost', now() - interval '3 minutes') RETURNING id`, [d.id, g.id]);
    await auto.revoke(d);
    const { rows: [gr] } = await s.db.query(`SELECT *, (terms->>'issuedAt')::bigint AS issued FROM aster_auto_grants WHERE id = $1`, [g.id]);
    const key = async () => (await s.db.query('SELECT k.*, k.reads_until > now() AS reading FROM aster_agent_keys k WHERE grant_id = $1', [g.id])).rows[0];
    const sealed = async () => (await s.ledger.query('SELECT sealed FROM signer.agent_keys WHERE key_id = $1', [(await key()).key_id])).rows[0].sealed;
    const req = async (action, params) => signer.send({ action, params, account: d.wallet, agent: gr.agent_address, key_id: (await key()).key_id, terms_issued_at: Number(gr.issued), purpose: 'test' });
    return { d, g: gr, intent: i.id, key, sealed, req };
  };

  // Ended with an unknown order: told to the signing service, kept sealed, and from now it only reads, for an hour.
  const a = await ended();
  await keys.retire();
  const k = await a.key();
  assert.equal(k.status, 'ended'); assert.equal(k.disabled_at, null, 'not shredded yet');
  assert.ok(k.reading && new Date(k.reads_until) - Date.now() > 59 * 60000, 'reads for an hour');
  assert.ok(await a.sealed(), 'still sealed in the signing service');
  assert.equal((await s.ledger.query('SELECT count(*)::int AS n FROM signer.aster_key_ends WHERE key_id = $1', [k.key_id])).rows[0].n, 1);
  // Reads are signed; nothing that writes, whatever the trade service asks: a close, a cancel, a margin setting.
  await a.req('positions', { symbol: 'BTCUSDT' });
  await assert.rejects(a.req('order', { symbol: 'BTCUSDT', side: 'SELL', type: 'MARKET', quantity: '0.001', reduceOnly: 'true', newClientOrderId: 'close-it', newOrderRespType: 'RESULT' }), refused('key_ended'));
  await assert.rejects(a.req('cancel', { symbol: 'BTCUSDT', origClientOrderId: 'x' }), refused('key_ended'));
  await assert.rejects(a.req('marginType', { symbol: 'BTCUSDT', marginType: 'ISOLATED' }), refused('key_ended'));
  // The trade service hands it out for reads only.
  await assert.rejects(keys.keyFor(a.g), refused('agent_key_not_live'));
  assert.equal((await keys.keyFor(a.g, { read: true })).key_id, k.key_id);
  // Kept while the order is unknown; read back with its own key, then shredded on the next pass.
  await keys.retire();
  assert.equal((await a.key()).disabled_at, null, 'kept while there is something to read');
  const lastReader = async () => (await s.ledger.query(`SELECT agent FROM signer.aster_signatures WHERE account = $1 AND action = 'queryOrder' ORDER BY id DESC LIMIT 1`, [a.d.wallet])).rows[0]?.agent;
  await auto.reconcile();
  const { rows: [read] } = await s.db.query('SELECT status FROM aster_auto_intents WHERE id = $1', [a.intent]);
  assert.equal(read.status, 'done', 'read back with the ended grant\'s own key');
  assert.equal(await lastReader(), a.g.agent_address.toLowerCase());
  await keys.retire();
  assert.ok((await a.key()).disabled_at, 'shredded once nothing is left to read'); assert.equal(await a.sealed(), null);

  // A grant of the same Aster account that's on reads before an ended key does: Aster may no longer list the old one
  // (#247 review). Another unknown order of the first grant, its key reading; then the user approves again.
  const a2 = await ended();
  await keys.retire();
  assert.ok((await a2.key()).reading);
  const again = await asterKeys.grant(a2.d, a2.d.user, { limits: LIMITS, ips: IPS });
  await auto.reconcile();
  assert.equal((await s.db.query('SELECT status FROM aster_auto_intents WHERE id = $1', [a2.intent])).rows[0].status, 'done');
  const { rows: [r2] } = await s.ledger.query(`SELECT agent FROM signer.aster_signatures WHERE account = $1 AND action = 'queryOrder' ORDER BY id DESC LIMIT 1`, [a2.d.wallet]);
  assert.equal(r2.agent, again.agent_address.toLowerCase(), 'read with the grant that is on');
  await auto.revoke(a2.d);

  // An order still being sent (a send a restart cut short is unknown only after ten minutes) keeps the key too.
  const e = await ended();
  await s.db.query(`UPDATE aster_auto_intents SET status = 'sending', finished_at = NULL WHERE id = $1`, [e.intent]);
  await keys.retire();
  const ek = await e.key();
  assert.equal(ek.disabled_at, null, 'kept while an order is being sent'); assert.ok(ek.reading);

  // The hour is up: the signing service reads nothing more with it, and it's shredded though the order is still unknown.
  const b = await ended();
  await keys.retire();
  const bk = await b.key();
  await s.ledger.query(`UPDATE signer.aster_key_ends SET ended_at = now() - interval '61 minutes' WHERE key_id = $1`, [bk.key_id]);
  await assert.rejects(b.req('positions', { symbol: 'BTCUSDT' }), refused('key_ended'));
  await s.db.query(`UPDATE aster_agent_keys SET reads_until = now() - interval '1 minute' WHERE id = $1`, [bk.id]);
  await assert.rejects(keys.keyFor(b.g, { read: true }), refused('agent_key_not_live'));
  await keys.retire();
  assert.ok((await b.key()).disabled_at, 'shredded when the hour is up'); assert.equal(await b.sealed(), null);
  assert.equal((await s.db.query('SELECT status FROM aster_auto_intents WHERE id = $1', [b.intent])).rows[0].status, 'unknown', 'still unknown: counted in full');

  // The signing service can't be told the grant ended: shredded at once, as if nothing were left to read.
  const c = await ended();
  const endKey = signerClient.asterEndKey;
  signerClient.asterEndKey = async () => { throw new Error('signing service down'); };
  t.after(() => { signerClient.asterEndKey = endKey; });
  await keys.retire();
  signerClient.asterEndKey = endKey;
  assert.ok((await c.key()).disabled_at, 'shredded at once'); assert.equal(await c.sealed(), null);
  assert.equal((await c.key()).reads_until, null);

  // Ended with nothing unknown: shredded at once (the case above this test covers), and endKey isn't asked.
  // Only the trade service's own account can end a key, and only an Aster key the signing service holds.
  await assert.rejects(signer.endKey({ key_id: `aster-agent-${'ef'.repeat(16)}`, account_id: '1' }), refused('unknown_key'));
  await assert.rejects(signer.endKey({ key_id: bk.key_id, account_id: String(Number(b.d.id) + 1) }), refused('wrong_agent'));
});

test('the signing service signs for Aster only what the user\'s terms and its own reads allow', { skip }, async t => {
  const s = await setup(t);
  const signer = require('../src/signer/aster');
  const keystore = require('../src/signer/keystore');
  const a = await account(s.db);
  const wallet = a.wallet;
  // The client order id Aster sees for one the trade service named: the signing service's own (#247 review).
  const W = id => signer.wireId(wallet, id);
  const made = await keystore.make({ key_id: `aster-agent-${'cd'.repeat(16)}`, account_id: String(a.id), venue: 'aster' });
  const agent = made.address.toLowerCase();
  const LIMITS = { max_trade_usd: 200, max_day_usd: 300, max_leverage: 5, markets: null };
  const until = Date.now() + 10 * DAY;

  // Terms: only from the account's own wallet, for a key the signing service holds for Aster.
  await assert.rejects(signer.receiveTerms(await asterKeys.signedTerms(ethers.Wallet.createRandom(), { agent, limits: LIMITS, validUntil: until, account: a.user.address })), refused('wrong_signer'));
  await assert.rejects(signer.receiveTerms(await asterKeys.signedTerms(a.user, { agent: ethers.Wallet.createRandom().address, limits: LIMITS, validUntil: until })), refused('unknown_key'));
  const terms = await asterKeys.signedTerms(a.user, { agent, limits: LIMITS, validUntil: until });
  await signer.receiveTerms(terms);
  const issued = terms.terms.issuedAt;
  const req = (action, params, o = {}) => signer.send({ action, params, account: wallet, agent, key_id: made.key_id, terms_issued_at: issued, purpose: 'test', ...o });
  const open = (o = {}) => Object.fromEntries(Object.entries({ symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', quantity: '0.002', price: '65325', timeInForce: 'IOC', newClientOrderId: `c${Math.random().toString(16).slice(2, 12)}`, newOrderRespType: 'RESULT', ...o }).filter(([, v]) => v !== undefined));

  // Nothing that isn't trading or reading; nothing the service sets itself.
  await assert.rejects(req('approveAgent', {}), refused('action_not_signed'));
  await assert.rejects(req('withdraw', {}), refused('action_not_signed'));
  await assert.rejects(req('positions', { user: wallet }), refused('bad_request'));
  // Reads are signed for a key it holds; a write only once Aster lists the key as the account's, as RektBull approves it.
  await req('positions', { symbol: 'BTCUSDT' });
  await assert.rejects(req('marginType', { symbol: 'BTCUSDT', marginType: 'ISOLATED' }), refused('agent_not_approved'));
  const approve = over => { s.approved[wallet] = new Map([[agent, { agentAddress: agent, agentName: 'rektbull-auto', ipWhitelist: IPS, expired: until, canSpotTrade: false, canPerpTrade: true, canWithdraw: false, ...over }]]); };
  for (const [over, why] of [[{ canWithdraw: true }, /may withdraw/], [{ canSpotTrade: true }, /spot/], [{ ipWhitelist: '1.2.3.4' }, /locked to 1\.2\.3\.4/], [{ expired: until + 2 * DAY }, /longer than the user's terms/]]) {
    approve(over);
    await assert.rejects(req('marginType', { symbol: 'BTCUSDT', marginType: 'ISOLATED' }), err => err.code === 'agent_not_approved' && why.test(JSON.stringify(err.checks)));
  }
  approve({});

  // Isolated margin only; leverage within the user's cap; an open only once both are set.
  await assert.rejects(req('marginType', { symbol: 'BTCUSDT', marginType: 'CROSSED' }), refused('cross_margin'));
  await assert.rejects(req('leverage', { symbol: 'BTCUSDT', leverage: '6' }), refused('over_leverage'));
  await assert.rejects(req('order', open()), refused('margin_unknown'));
  await req('marginType', { symbol: 'BTCUSDT', marginType: 'ISOLATED' });
  await req('leverage', { symbol: 'BTCUSDT', leverage: '3' });

  // An open: limit IOC, within the band of the mark, within the per-trade amount, in a market the terms cover.
  await assert.rejects(req('order', open({ type: 'MARKET', price: undefined, timeInForce: undefined })), refused('market_order'));
  await assert.rejects(req('order', open({ timeInForce: 'GTC' })), refused('not_ioc'));
  await assert.rejects(req('order', open({ price: '65400' })), refused('outside_band'));
  await assert.rejects(req('order', open({ quantity: '0.004' })), refused('over_trade_limit'));
  // The per-trade amount exactly, never 1% over it (#247 review): $200.01 is refused, though within 1%.
  await assert.rejects(req('order', open({ quantity: '0.003', price: '66670' })), refused('outside_band'));
  s.mark = 66670; // 0.003 at 66670.1 is $200.0103
  await assert.rejects(req('order', open({ quantity: '0.003', price: '66670.1' })), refused('over_trade_limit'));
  // A short fills at its limit or higher: it counts at its limit over 1 - band, and the band above that (#247 review).
  // At mark 66500, 0.003 sold at the band's edge (66167.5) is $198.50 at its limit, but counts as $200.50: refused.
  s.mark = 66500;
  await assert.rejects(req('order', open({ side: 'SELL', quantity: '0.003', price: '66167.5' })), refused('over_trade_limit'));
  s.mark = 65000;
  await assert.rejects(req('order', open({ symbol: 'THINUSDT', quantity: '50', price: '1' })), refused('needs_opt_in'));
  await assert.rejects(req('order', open(), { terms_issued_at: issued - 1 }), refused('terms_not_current'));
  const once = open({ price: '65324.9' });
  const before = s.sent.length;
  await req('order', once);
  assert.equal(s.sent.slice(before).filter(x => x.path === '/fapi/v3/order').length, 1, 'signed and sent');
  // Counted exactly as checked, never rounded to the cent (#247 review): 0.002 at 65324.9 is $130.6498, not $130.65.
  const { rows: [counted] } = await s.ledger.query('SELECT notional_usd, filled_usd FROM signer.aster_opens WHERE client_id = $1', [once.newClientOrderId]);
  assert.equal(Number(counted.notional_usd), 0.002 * 65324.9); assert.equal(Number(counted.filled_usd), 0.002 * 65324.9);
  await assert.rejects(req('order', once), refused('already_signed'));
  // An open Aster refuses took nothing: it stops counting against the 24 hours (#247 review), so the next one fits.
  s.refuseNext = { code: -2019, msg: 'Margin is insufficient.' };
  await assert.rejects(req('order', open()), refused('aster_refused'));
  // Two steps (#247 review): an open signed and held is sent only when the trade service asks again, once.
  const opensSent = () => s.sent.filter(x => x.method === 'POST' && x.path === '/fapi/v3/order' && x.p.type === 'LIMIT' && x.p.reduceOnly !== 'true').length;
  const heldCount = async () => (await s.ledger.query('SELECT count(*)::int AS n FROM signer.aster_held')).rows[0].n;
  const opens0 = opensSent();
  // Only an open is held: a cancel, a close or a margin setting goes in one step.
  await assert.rejects(req('marginType', { symbol: 'BTCUSDT', marginType: 'ISOLATED' }, { hold: true }), refused('bad_request'));
  await assert.rejects(req('order', { symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', stopPrice: '61750', quantity: '0.002', reduceOnly: 'true', workingType: 'MARK_PRICE', newClientOrderId: 'held-close' }, { hold: true }), refused('bad_request'));
  // Dropped: never sent, and it stops counting against the 24 hours, so the next one fits.
  const dropMe = open();
  const h1 = await req('order', dropMe, { hold: true });
  assert.match(h1.held, /^[0-9a-f]{48}$/); assert.equal(h1.answer, undefined);
  assert.equal(opensSent(), opens0, 'held, not sent'); assert.equal(await heldCount(), 1);
  assert.deepEqual(await signer.sendHeld({ held: h1.held, go: false }), { sent: false });
  await assert.rejects(signer.sendHeld({ held: h1.held, go: true }), refused('not_held'));
  assert.equal(opensSent(), opens0, 'dropped, never sent');
  const { rows: [d1] } = await s.ledger.query('SELECT filled_usd, settled_at FROM signer.aster_opens WHERE client_id = $1', [dropMe.newClientOrderId]);
  assert.ok(Number(d1.filled_usd) === 0 && d1.settled_at, 'off the 24 hours');
  // Its time run out: dropped by the next request, never sent.
  const h2 = await req('order', open(), { hold: true });
  await s.ledger.query('UPDATE signer.aster_held SET send_by = $2 WHERE token = $1', [h2.held, Date.now() - 1]);
  await req('positions', { symbol: 'BTCUSDT' });
  assert.equal(await heldCount(), 0);
  await assert.rejects(signer.sendHeld({ held: h2.held, go: true }), refused('not_held'));
  // Its time running out between the trade service's two asks: refused at sending, as one step's would be.
  const h3 = await req('order', open(), { hold: true });
  await s.ledger.query('UPDATE signer.aster_held SET send_by = $2 WHERE token = $1', [h3.held, Date.now() + 50]);
  await new Promise(r => setTimeout(r, 80));
  const L = require('../src/signer/ledger'); const tx0 = L.tx; // taken by sendHeld itself, not the sweep, to reach the check at sending
  L.tx = fn => tx0.call(L, c => fn({ query: (sql, ...a) => (/DELETE FROM signer\.aster_held WHERE send_by/.test(sql) ? { rows: [] } : c.query(sql, ...a)) }));
  try { await assert.rejects(signer.sendHeld({ held: h3.held, go: true }), refused('too_late')); } finally { L.tx = tx0; }
  assert.equal(opensSent(), opens0, 'never sent late');
  // Its held record not saved: nothing is reserved against the 24 hours, nothing recorded, nothing sent (#247 review).
  const lost = open();
  await s.ledger.query(`CREATE FUNCTION signer.no_hold() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'not saved'; END $$;
    CREATE TRIGGER no_hold BEFORE INSERT ON signer.aster_held FOR EACH ROW EXECUTE FUNCTION signer.no_hold()`);
  try { await assert.rejects(req('order', lost, { hold: true }), /not saved/); } finally { await s.ledger.query('DROP TRIGGER no_hold ON signer.aster_held; DROP FUNCTION signer.no_hold()'); }
  assert.equal((await s.ledger.query('SELECT count(*)::int AS n FROM signer.aster_opens WHERE client_id = $1', [lost.newClientOrderId])).rows[0].n, 0, 'not reserved');
  assert.equal((await s.ledger.query('SELECT count(*)::int AS n FROM signer.aster_orders WHERE client_id = $1', [lost.newClientOrderId])).rows[0].n, 0, 'not recorded');
  assert.equal(opensSent(), opens0);
  // Its drop cut short: it stays held, and still counts, until a drop or a sweep finishes it (#247 review).
  const breakDrops = on => s.ledger.query(on
    ? `CREATE FUNCTION signer.no_drop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'cut short'; END $$;
       CREATE TRIGGER no_drop BEFORE DELETE ON signer.aster_orders FOR EACH ROW EXECUTE FUNCTION signer.no_drop()`
    : 'DROP TRIGGER no_drop ON signer.aster_orders; DROP FUNCTION signer.no_drop()');
  const unsettled = async id => (await s.ledger.query('SELECT settled_at FROM signer.aster_opens WHERE client_id = $1', [id])).rows[0].settled_at === null;
  const cut = open();
  const h5 = await req('order', cut, { hold: true });
  await breakDrops(true);
  try { await assert.rejects(signer.sendHeld({ held: h5.held, go: false }), /cut short/); } finally { await breakDrops(false); }
  assert.equal(await heldCount(), 1, 'still held'); assert.ok(await unsettled(cut.newClientOrderId), 'still counted');
  assert.deepEqual(await signer.sendHeld({ held: h5.held, go: false }), { sent: false });
  assert.equal(await heldCount(), 0); assert.ok(!(await unsettled(cut.newClientOrderId)), 'dropped on the second try');
  const swept = open();
  const h6 = await req('order', swept, { hold: true });
  await s.ledger.query('UPDATE signer.aster_held SET send_by = $2 WHERE token = $1', [h6.held, Date.now() - 1]);
  await breakDrops(true);
  try { await req('positions', { symbol: 'BTCUSDT' }); } finally { await breakDrops(false); } // a failed sweep blocks nothing
  assert.equal(await heldCount(), 1, 'kept for the next sweep'); assert.ok(await unsettled(swept.newClientOrderId));
  await req('positions', { symbol: 'BTCUSDT' });
  assert.equal(await heldCount(), 0); assert.ok(!(await unsettled(swept.newClientOrderId)), 'swept on the next request');
  assert.equal(opensSent(), opens0, 'none of them sent');
  // Sent: exactly the open signed, once, and counted as any open (within the 24-hour amount the service itself signed).
  const sendMe = open();
  const h4 = await req('order', sendMe, { hold: true });
  const done = await signer.sendHeld({ held: h4.held, go: true });
  assert.equal(done.answer.clientOrderId, sendMe.newClientOrderId, 'answered with the trade service\'s own id');
  assert.equal(opensSent(), opens0 + 1);
  assert.equal(s.sent.at(-1).p.newClientOrderId, W(sendMe.newClientOrderId));
  await assert.rejects(signer.sendHeld({ held: h4.held, go: true }), refused('not_held'));
  assert.equal(opensSent(), opens0 + 1, 'sent once');
  await assert.rejects(signer.sendHeld({ held: 'nope' }), refused('bad_request'));
  await assert.rejects(req('order', open()), refused('over_day_limit'));
  // Every order names its client order id, exits too.
  await assert.rejects(req('order', { symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', stopPrice: '61750', quantity: '0.002', reduceOnly: 'true', workingType: 'MARK_PRICE' }), refused('bad_request'));

  // Cancels only of orders it placed; closes reduce-only, within the band, or a stop-loss or take-profit.
  await assert.rejects(req('cancel', { symbol: 'BTCUSDT', orderId: '999' }), refused('no_order'));
  await assert.rejects(req('cancel', { symbol: 'BTCUSDT' }), refused('bad_request'));
  const { rows: [mine] } = await s.ledger.query('SELECT order_id, client_id FROM signer.aster_orders WHERE account = $1 AND order_id IS NOT NULL LIMIT 1', [wallet]);
  // Both ids named: both must be that same automatic order's (Aster may cancel by either), never one of ours and the user's.
  await assert.rejects(req('cancel', { symbol: 'BTCUSDT', orderId: mine.order_id, origClientOrderId: 'users-own-stop' }), refused('no_order'));
  await req('cancel', { symbol: 'BTCUSDT', orderId: mine.order_id, origClientOrderId: mine.client_id });
  await req('cancel', { symbol: 'BTCUSDT', orderId: mine.order_id });
  // An exit is recorded by its client order id before it's sent: if what follows Aster's answer is lost, it is still
  // this service's to cancel by that id (#247 review).
  const recordAfter = s.ledger.query;
  s.ledger.query = function (sql, ...rest) { if (/UPDATE signer\.aster_orders SET order_id/.test(sql)) throw new Error('the ledger went away'); return recordAfter.call(this, sql, ...rest); };
  await assert.rejects(req('order', { symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', stopPrice: '61750', quantity: '0.002', reduceOnly: 'true', workingType: 'MARK_PRICE', newClientOrderId: 'slexit1' }), /the ledger went away/);
  s.ledger.query = recordAfter;
  assert.equal(s.sent.filter(x => x.p.newClientOrderId === W('slexit1')).length, 1, 'Aster took it');
  await req('cancel', { symbol: 'BTCUSDT', origClientOrderId: 'slexit1' });
  // Only Aster's "Order does not exist" says such an exit is gone: any other refusal of the read says nothing either way,
  // so the trade service keeps it to cancel again, and warns the user, rather than taking it for gone (#264 review).
  s.ledger.query = function (sql, ...rest) { if (/UPDATE signer\.aster_orders SET order_id/.test(sql)) throw new Error('the ledger went away'); return recordAfter.call(this, sql, ...rest); };
  await assert.rejects(req('order', { symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', stopPrice: '61750', quantity: '0.002', reduceOnly: 'true', workingType: 'MARK_PRICE', newClientOrderId: 'slexit0' }), /the ledger went away/);
  s.ledger.query = recordAfter;
  s.refuseQuery = { [W('slexit0')]: { code: -1000, msg: 'An unknown error occured while processing the request.' } };
  await assert.rejects(req('cancel', { symbol: 'BTCUSDT', origClientOrderId: 'slexit0' }), refused('not_verified'));
  assert.equal(s.sent.filter(x => x.method === 'DELETE' && x.p.origClientOrderId === W('slexit0')).length, 0, 'not cancelled, and not taken for gone');
  s.refuseQuery = null;
  await req('cancel', { symbol: 'BTCUSDT', origClientOrderId: 'slexit0' });
  await req('order', { symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', stopPrice: '61750', quantity: '0.002', reduceOnly: 'true', workingType: 'MARK_PRICE', newClientOrderId: 'slexit2' });
  // The user's own stop holds a client id, made a moment ago with the very size and price an automatic exit would use.
  // An order the trade service names after it goes to Aster under the signing service's own id, so it never meets the
  // user's: Aster takes it as a separate order, and a cancel by that name cancels only it (#247 review).
  s.orders['users-stop'] = { orderId: 777, clientOrderId: 'users-stop', symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', origType: 'STOP_MARKET', origQty: '0.002', price: '0', stopPrice: '61750', time: Date.now(), status: 'NEW' };
  s.loseNext = true; // and its answer is lost: the cancel finds the order by the signing service's own id
  await assert.rejects(req('order', { symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', stopPrice: '61750', quantity: '0.002', reduceOnly: 'true', workingType: 'MARK_PRICE', newClientOrderId: 'users-stop' }), /gateway timeout/);
  assert.ok(s.orders[W('users-stop')], 'Aster holds ours apart from the user\'s');
  await req('cancel', { symbol: 'BTCUSDT', origClientOrderId: 'users-stop' });
  assert.equal(s.orders['users-stop'].status, 'NEW', 'the user\'s stop stays');
  assert.equal(s.sent.filter(x => x.method === 'DELETE' && (x.p.origClientOrderId === 'users-stop' || x.p.orderId === '777')).length, 0, 'the user\'s stop is never cancelled');
  // No request names a client id the trade service chose.
  assert.ok(s.sent.filter(x => x.p.newClientOrderId || x.p.origClientOrderId).every(x => /^rb[0-9a-f]{32}$/.test(x.p.newClientOrderId || x.p.origClientOrderId)), 'Aster sees only the signing service\'s ids');
  // A client id is used once per market.
  await assert.rejects(req('order', { symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', stopPrice: '61750', quantity: '0.002', reduceOnly: 'true', workingType: 'MARK_PRICE', newClientOrderId: 'slexit2' }), refused('already_signed'));
  // Cancels go by Aster's own id for the order, so Aster acts on that one alone.
  const cancelled = s.sent.filter(x => x.method === 'DELETE' && x.p.origClientOrderId === W('slexit1'));
  assert.equal(cancelled.length, 1);
  assert.equal(cancelled[0].p.orderId, String(s.orders[W('slexit1')].orderId));

  // An open Aster never received (lost on the way, or the signer stopped once it was taken to be sent): Aster has no
  // order by its id. 15 minutes after it was signed, it no longer counts against the 24 hours, and isn't the key's to
  // cancel; sooner (Aster may not show it yet), and while it's held, it still counts (#247 review).
  const absentOpen = async (id, ago) => {
    await s.ledger.query(`INSERT INTO signer.aster_opens (client_id, account, agent, symbol, notional_usd, signed_at) VALUES ($1, $2, $3, 'BTCUSDT', 40, now() - make_interval(mins => $4))`, [id, wallet, agent, ago]);
    await s.ledger.query(`INSERT INTO signer.aster_orders (account, symbol, client_id, agent, request) VALUES ($1, 'BTCUSDT', $2, $3, '{}')`, [wallet, id, agent]);
    s.absent.add(W(id));
  };
  const openRow = async id => (await s.ledger.query('SELECT filled_usd, settled_at FROM signer.aster_opens WHERE client_id = $1', [id])).rows[0];
  const orderRows = async id => (await s.ledger.query('SELECT count(*)::int AS n FROM signer.aster_orders WHERE client_id = $1', [id])).rows[0].n;
  await absentOpen('absent-old', 16);
  await absentOpen('absent-new', 1);
  for (const id of ['absent-old', 'absent-new']) await assert.rejects(req('queryOrder', { symbol: 'BTCUSDT', origClientOrderId: id }), refused('aster_refused'));
  assert.deepEqual([Number((await openRow('absent-old')).filled_usd), !!(await openRow('absent-old')).settled_at, await orderRows('absent-old')], [0, true, 0], 'never placed: released');
  assert.deepEqual([(await openRow('absent-new')).settled_at, await orderRows('absent-new')], [null, 1], 'too soon to tell: still counted');
  // Only a read-back of the open itself tells: its own market, by its client id alone. Asked in another market, or with
  // an order id too, Aster's -2013 may be about something else, and the open (perhaps filled) still counts.
  await absentOpen('absent-elsewhere', 16);
  await absentOpen('absent-both', 16);
  await assert.rejects(req('queryOrder', { symbol: 'ETHUSDT', origClientOrderId: 'absent-elsewhere' }), refused('aster_refused'));
  await assert.rejects(req('queryOrder', { symbol: 'BTCUSDT', orderId: '999', origClientOrderId: 'absent-both' }), refused('aster_refused'));
  for (const id of ['absent-elsewhere', 'absent-both']) assert.deepEqual([(await openRow(id)).settled_at, await orderRows(id)], [null, 1], `not the open's own read-back: still counted (${id})`);
  s.absent.clear();

  // A read-back settles an open only from Aster's answer for that very order.
  await s.ledger.query(`INSERT INTO signer.aster_opens (client_id, account, agent, symbol, notional_usd) VALUES ('unread1', $1, $2, 'BTCUSDT', 1)`, [wallet, agent]);
  s.queried = 'another-order';
  await req('queryOrder', { symbol: 'BTCUSDT', origClientOrderId: 'unread1' });
  const settledAt = async () => (await s.ledger.query(`SELECT settled_at FROM signer.aster_opens WHERE client_id = 'unread1'`)).rows[0].settled_at;
  assert.equal(await settledAt(), null, 'not settled by an answer for another order');
  s.queried = null;
  await req('queryOrder', { symbol: 'BTCUSDT', origClientOrderId: 'unread1' });
  assert.ok(await settledAt(), 'settled by its own');
  // Sent only within the time the trade service gave: after it, nothing goes to Aster.
  const sentBefore = s.sent.length;
  await assert.rejects(req('positions', { symbol: 'BTCUSDT' }, { send_by: Date.now() - 1 }), refused('too_late'));
  assert.equal(s.sent.length, sentBefore, 'nothing sent');
  // Nor once that time runs out during the last read before sending (#247 review).
  const quick = s.ledger.query;
  s.ledger.query = async function (sql, ...rest) { if (/SELECT shredded_at FROM signer\.agent_keys/.test(sql)) await new Promise(r => setTimeout(r, 400)); return quick.call(this, sql, ...rest); };
  await assert.rejects(req('positions', { symbol: 'BTCUSDT' }, { send_by: Date.now() + 200 }), refused('too_late'));
  s.ledger.query = quick;
  assert.equal(s.sent.length, sentBefore, 'nothing sent after the wait');
  await assert.rejects(req('order', { symbol: 'BTCUSDT', side: 'SELL', type: 'LIMIT', price: '60000', quantity: '0.002', timeInForce: 'IOC', reduceOnly: 'true', newClientOrderId: 'close1' }), refused('outside_band'));

  // Terms only from the account: for another account, nothing.
  await assert.rejects(req('positions', {}, { account: ethers.Wallet.createRandom().address.toLowerCase() }), refused('wrong_account'));

  // Every signature logged before it's sent, in the signing service's record and the trade database's.
  const { rows: [n] } = await s.ledger.query('SELECT count(*)::int AS n FROM signer.aster_signatures WHERE agent = $1', [agent]);
  const { rows: [k] } = await s.db.query('SELECT count(*)::int AS n FROM key_signatures WHERE signer = $1', [agent]);
  // Six more than went to Aster, each signed and never sent: the read refused as too late after the slow last read, and
  // the five held opens dropped, timed out, refused as too late, dropped on a second try and swept on a second try.
  // The open whose held record wasn't saved was signed too: its own record went with it, but the trade database's log,
  // which the daily audit matches against KMS, kept it.
  const toAster = s.sent.filter(x => x.p.signer === agent).length;
  assert.equal(n.n, toAster + 6); assert.equal(k.n, toAster + 7);
  assert.equal(s.kms.wrap.decrypts, toAster + 7, 'the key opened once per signature');

  // A close or a cancel is protective in the signing service too: a provider's daily limit never refuses it, or the
  // reads it needs here, where other calls stop short of it (#247 review).
  const usage = require('../src/providers/usage');
  const env = require('../src/config/env');
  const limits = { ...env.providerDailyLimits };
  t.after(() => { env.providerDailyLimits = limits; });
  const day = new Date().toISOString().slice(0, 10);
  env.providerDailyLimits = { ...limits, 'aster-trade': Math.max(1, usage._counts.get(`aster-trade|${day}`) || 0) };
  await assert.rejects(req('positions', { symbol: 'BTCUSDT' }), err => err.isProviderLimit === true, 'a read for nothing protective stops short of the limit');
  await req('positions', { symbol: 'BTCUSDT' }, { protective: true }); // the trade service's read for a close
  await req('order', { symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', stopPrice: '61750', quantity: '0.002', reduceOnly: 'true', workingType: 'MARK_PRICE', newClientOrderId: 'slexit3' });
  await req('cancel', { symbol: 'BTCUSDT', origClientOrderId: 'slexit3' });
  await assert.rejects(req('order', open()), err => err.isProviderLimit === true, 'an open isn\'t protective');
  env.providerDailyLimits = limits;

  // An approval on Aster that outlasts the user's terms blocks opens, never a close or a cancel (#247 review).
  approve({ expired: until + 2 * DAY });
  await assert.rejects(req('order', open()), refused('agent_not_approved'));
  await req('order', { symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', stopPrice: '61750', quantity: '0.002', reduceOnly: 'true', workingType: 'MARK_PRICE', newClientOrderId: 'slexit4' });
  await req('cancel', { symbol: 'BTCUSDT', origClientOrderId: 'slexit4' });

  // Terms that end while an open is checked: it's refused at the last moment, and nothing reaches Aster (#247 review).
  const shortUntil = Date.now() + 1500;
  const brief = await asterKeys.signedTerms(a.user, { agent, limits: { ...LIMITS, max_day_usd: 100000 }, validUntil: shortUntil });
  await signer.receiveTerms(brief);
  approve({ expired: shortUntil });
  const slow = s.ledger.query;
  let keyReads = 0; // the last of the open's key reads, just before sending, is the slow one (its approval read comes first)
  s.ledger.query = async function (sql, ...rest) { if (/SELECT shredded_at FROM signer\.agent_keys/.test(sql) && ++keyReads > 1) await new Promise(r => setTimeout(r, Math.max(0, shortUntil - Date.now()) + 50)); return slow.call(this, sql, ...rest); };
  const late = open();
  const sentThen = s.sent.length;
  await assert.rejects(req('order', late, { terms_issued_at: brief.terms.issuedAt, send_by: Date.now() + 10000 }), refused('terms_ended'));
  s.ledger.query = slow;
  assert.equal(s.sent.slice(sentThen).filter(x => x.method === 'POST' && x.path === '/fapi/v3/order').length, 0, 'nothing opened after the terms ended');
  const { rows: [left] } = await s.ledger.query('SELECT filled_usd, settled_at FROM signer.aster_opens WHERE client_id = $1', [late.newClientOrderId]);
  assert.ok(left.settled_at && Number(left.filled_usd) === 0, 'its reservation is let go as never placed');
  const { rows: noRecord } = await s.ledger.query('SELECT 1 FROM signer.aster_orders WHERE client_id = $1', [late.newClientOrderId]);
  assert.equal(noRecord.length, 0, 'and it leaves nothing to cancel');

  // Shredded: nothing more is signed with it.
  await keystore.shred({ venue: 'aster', key_id: made.key_id, account_id: String(a.id), reason: 'test' });
  await assert.rejects(req('positions', {}), refused('agent_key_disabled'));
});

test('Aster\'s request budget is split between the services that share RektBull\'s outbound address (#247 review)', () => {
  const { execFileSync } = require('node:child_process');
  const budget = role => Number(execFileSync(process.execPath, ['-e', "process.stdout.write(String(require('./src/config/env').asterWeightPerMinute))"], { cwd: require('node:path').join(__dirname, '..'), env: { ...process.env, SERVICE_ROLE: role, ASTER_WEIGHT_PER_MINUTE: '' } }));
  const [trade, signer, web] = [budget('trade'), budget('signer'), budget('web')];
  // One trade instance and up to two signing service instances (cloudbuild.yaml), under Aster's 2,400 a minute per IP.
  assert.ok(trade + 2 * signer < 2400, `${trade} + 2 × ${signer}`);
  assert.equal(web, 1800, 'the web service has its own address');
});

test('property: whatever is asked, Aster sees only the account\'s own trading, within its terms, with its own key', { skip, timeout: 600000 }, async t => {
  const { gen } = require('./helpers/fuzz');
  const s = await setup(t);
  const signer = require('../src/signer/aster');
  const keystore = require('../src/signer/keystore');
  const LIMITS = { max_trade_usd: 200, max_day_usd: 500, max_leverage: 5, markets: null };
  const until = Date.now() + 10 * DAY;
  // Two accounts, each with its own key, terms and approval, isolated at 3x on BTC.
  const accts = [];
  for (const hex of ['e1', 'e2']) {
    const a = await account(s.db);
    const made = await keystore.make({ key_id: `aster-agent-${hex.repeat(16)}`, account_id: String(a.id), venue: 'aster' });
    const agent = made.address.toLowerCase();
    const terms = await asterKeys.signedTerms(a.user, { agent, limits: LIMITS, validUntil: until });
    await signer.receiveTerms(terms);
    s.approved[a.wallet] = new Map([[agent, { agentAddress: agent, agentName: 'rektbull-auto', ipWhitelist: IPS, expired: until, canSpotTrade: false, canPerpTrade: true, canWithdraw: false }]]);
    // placed: the ids Aster saw (wire ids); named: the trade service's own ids for the same orders, which it cancels by.
    const x = { wallet: a.wallet, agent, key: made.key_id, issued: terms.terms.issuedAt, placed: new Set(), named: new Set() };
    const req = (action, params) => signer.send({ action, params, account: x.wallet, agent, key_id: x.key, terms_issued_at: x.issued, purpose: 'test' });
    await req('marginType', { symbol: 'BTCUSDT', marginType: 'ISOLATED' });
    await req('leverage', { symbol: 'BTCUSDT', leverage: '3' });
    accts.push(x);
  }
  const { seed, runs, g } = gen();
  const envMod = require('../src/config/env');
  const band = envMod.asterAutoPriceBandBps / 10000;
  const weight = envMod.asterWeightPerMinute;
  envMod.asterWeightPerMinute = 1e9; // thousands of requests a minute here: Aster's request budget isn't what's tested
  t.after(() => { envMod.asterWeightPerMinute = weight; });
  const opened = {};
  const tally = { sent: {}, refused: {} };
  const KINDS = ['open', 'close', 'stop', 'cancel', 'leverage'];
  for (let i = 0; i < runs || (!KINDS.every(k => tally.sent[k] > 0) && i < runs * 4); i++) {
    const [own, other] = g.bool() ? accts : [accts[1], accts[0]];
    const kind = g.pick(['open', 'open', 'close', 'stop', 'cancel', 'cancel', 'leverage', 'marginType', 'read', 'other']);
    const px = f => String(Math.round(s.mark * f * 10) / 10);
    const cid = () => g.odd(() => `c${g.int(1, 1e9).toString(16)}`, [undefined, '', 'x'.repeat(80)]);
    let action = ['open', 'close', 'stop'].includes(kind) ? 'order' : kind;
    let params;
    if (kind === 'open') params = { symbol: g.odd(() => g.pick(['BTCUSDT', 'BTCUSDT', 'THINUSDT', 'ETHUSDT'])), side: g.odd(() => g.pick(['BUY', 'SELL'])), type: g.odd(() => g.pick(['LIMIT', 'LIMIT', 'MARKET', 'STOP'])), quantity: g.odd(() => g.pick(['0.001', '0.002', '0.003', '0.01'])), price: g.odd(() => px(g.pick([1, 1.002, 0.998, 1.004, 0.996, 1.02]))), timeInForce: g.odd(() => g.pick(['IOC', 'IOC', 'GTC', 'GTX'])), newClientOrderId: cid() };
    if (kind === 'close') params = { symbol: 'BTCUSDT', side: g.pick(['BUY', 'SELL']), type: g.odd(() => g.pick(['LIMIT', 'MARKET'])), quantity: g.odd(() => g.pick(['0.001', '0.002', '1'])), price: px(g.pick([1, 0.997, 1.003, 0.9])), timeInForce: g.odd(() => 'IOC'), reduceOnly: g.odd(() => 'true', ['false', 'TRUE', true]), newClientOrderId: cid(), ...(g.bool(0.15) ? { closePosition: 'true' } : {}) };
    if (kind === 'stop') params = { symbol: 'BTCUSDT', side: g.pick(['BUY', 'SELL']), type: g.odd(() => g.pick(['STOP_MARKET', 'TAKE_PROFIT_MARKET'])), stopPrice: px(g.pick([0.95, 1.05, 0.9, 1.1])), quantity: '0.002', reduceOnly: g.odd(() => 'true', ['false']), workingType: g.odd(() => 'MARK_PRICE', ['CONTRACT_PRICE']), newClientOrderId: cid(), ...(g.bool(0.15) ? { closePosition: 'true' } : {}) };
    if (kind === 'cancel') {
      // By the trade service's own id for an order (as it cancels), the other account's, the wire id Aster saw (never
      // the service's to cancel by: it may be the user's own order's), the user's own or one never placed.
      const pool = set => [...set].length ? [g.pick([...set])] : [];
      const name = g.pick([...pool(own.named), ...pool(own.named), ...pool(other.named), ...pool(own.placed), 'users-own-stop', `c${g.int(1, 1e6)}`]);
      params = g.bool(0.7) ? { symbol: 'BTCUSDT', origClientOrderId: name } : { symbol: 'BTCUSDT', orderId: String(g.int(1, 400)) };
    }
    if (kind === 'leverage') params = { symbol: g.odd(() => 'BTCUSDT'), leverage: g.odd(() => String(g.int(1, 20))) };
    if (kind === 'marginType') params = { symbol: 'BTCUSDT', marginType: g.pick(['ISOLATED', 'CROSSED']) };
    if (kind === 'read') { action = g.pick(['positions', 'openOrders', 'balance', 'queryOrder']); params = action === 'balance' ? {} : { symbol: 'BTCUSDT' }; }
    if (kind === 'other') { action = g.pick(['withdraw', 'approveAgent', 'delAgent', 'approveBuilder', 'transfer', 'spotOrder', 'order ']); params = { asset: 'USDT', amount: '100', agentAddress: ethers.Wallet.createRandom().address }; }
    if (params && g.bool(0.05)) params.user = other.wallet; // a field the service sets itself
    const mix = g.bool(0.15);
    const body = { action, params, account: mix && g.bool() ? other.wallet : own.wallet, agent: mix && g.bool() ? other.agent : own.agent, key_id: mix && g.bool() ? other.key : own.key, terms_issued_at: g.odd(() => own.issued, [own.issued - 1, 0]), purpose: 'fuzz' };
    const where = `seed ${seed}, case ${i}: ${JSON.stringify(body).slice(0, 300)}`;
    const from = s.sent.length;
    const asked = params?.newClientOrderId;
    try {
      await signer.send(body);
    } catch (err) {
      assert.ok(err instanceof signer.SignRefused || err.refused || typeof err.code === 'string', `${where}: a crash, not a refusal: ${err.stack}`);
      tally.refused[err.code] = (tally.refused[err.code] || 0) + 1;
    }
    for (const x of s.sent.slice(from)) {
      if (x.method === 'GET' && x.path !== '/fapi/v3/agent') continue; // reads (and the service's own reads of the account)
      if (x.path === '/fapi/v3/agent') continue;
      const who = accts.find(a => a.wallet === String(x.p.user).toLowerCase());
      assert.ok(who, `${where}: sent for ${x.p.user}, not one of the accounts`);
      assert.equal(String(x.p.signer).toLowerCase(), who.agent, `${where}: signed with another account's key`);
      assert.equal(body.account, who.wallet, `${where}: one account's request sent for another`);
      assert.equal(body.key_id, who.key);
      assert.ok(['/fapi/v3/order', '/fapi/v3/leverage', '/fapi/v3/marginType'].includes(x.path), `${where}: sent ${x.method} ${x.path}`);
      if (x.path === '/fapi/v3/marginType') { assert.equal(x.p.marginType, 'ISOLATED'); continue; }
      if (x.path === '/fapi/v3/leverage') { assert.ok(Number(x.p.leverage) >= 1 && Number(x.p.leverage) <= 5, `${where}: ${x.p.leverage}x`); tally.sent.leverage = (tally.sent.leverage || 0) + 1; continue; }
      if (x.method === 'DELETE') {
        assert.ok(who.placed.has(x.p.origClientOrderId) || [...who.placed].some(c => String(s.orders[c]?.orderId) === String(x.p.orderId)), `${where}: cancelled an order this service didn't place for the account`);
        tally.sent.cancel = (tally.sent.cancel || 0) + 1;
        continue;
      }
      assert.equal(x.p.closePosition, undefined, `${where}: a closePosition order (it can close what the user holds)`);
      assert.match(x.p.newClientOrderId, /^rb[0-9a-f]{32}$/);
      who.placed.add(x.p.newClientOrderId);
      who.named.add(asked);
      if (x.p.type === 'LIMIT') {
        assert.equal(x.p.timeInForce, 'IOC', `${where}: not immediate-or-cancel`);
        const p = Number(x.p.price);
        assert.ok(x.p.side === 'BUY' ? p <= s.mark * (1 + band) * 1.001 : p >= s.mark * (1 - band) * 0.999, `${where}: ${p} outside the band of ${s.mark}`);
        if (x.p.reduceOnly === 'true') { tally.sent.close = (tally.sent.close || 0) + 1; continue; }
        const usd = Number(x.p.quantity) * p;
        assert.ok(usd <= LIMITS.max_trade_usd, `${where}: an open of $${usd}`);
        opened[who.wallet] = (opened[who.wallet] || 0) + usd;
        assert.ok(opened[who.wallet] <= LIMITS.max_day_usd * 1.02, `${where}: $${opened[who.wallet]} in 24 hours`);
        tally.sent.open = (tally.sent.open || 0) + 1;
      } else {
        assert.ok(['STOP_MARKET', 'TAKE_PROFIT_MARKET'].includes(x.p.type), `${where}: a ${x.p.type} order`);
        assert.equal(x.p.reduceOnly, 'true', `${where}: a trigger that can open`);
        assert.equal(x.p.workingType, 'MARK_PRICE');
        tally.sent.stop = (tally.sent.stop || 0) + 1;
      }
    }
  }
  for (const k of KINDS) assert.ok(tally.sent[k] > 0, `seed ${seed}: no ${k} sent: ${JSON.stringify(tally)}`);
  t.diagnostic(`seed ${seed}: ${JSON.stringify(tally)}`);
});
