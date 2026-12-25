#!/usr/bin/env node
/**
 * The owner's tools for Hyperliquid agent keys (docs/HYPERLIQUID.md, "The agent keys"). Run them with YOUR OWN
 * credentials, never a service's.
 *
 * Stopping one account at once (sealed keys, the default storage): records the stop in the trade service's ledger
 * first (the key ended, its grant revoked, what it had queued cancelled), then shreds that agent's sealed key in the
 * signing service's records, so it signs nothing again. Recorded in both, a restore of either database alone doesn't
 * undo it (after a restore of the signing service's, `reshred` below shreds it again). Run it with your own
 * connections to both databases (DATABASE_URL and SIGNER_DATABASE_URL in your shell; a role allowed to update
 * hl_agent_keys, hl_auto_grants and hl_auto_intents, and Aster's aster_agent_keys, aster_auto_grants and aster_auto_intents, and one allowed to update signer.agent_keys):
 *
 *   node scripts/hl-agent-keys.js shred 0xAGENT          # shows the key it would shred
 *   node scripts/hl-agent-keys.js shred 0xAGENT --yes    # shreds it (for good: it can't be undone)
 *
 * After restoring the signing service's database (a backup or a point in time): a restore can bring back sealed keys
 * shredded after that point, which the trade service won't ask to shred again (it already recorded them ended), and
 * lose keys made after it, which grants may still name. This shreds again every sealed key the trade service's ledger
 * has ended (the owner's own stops included: `shred` records them there too), and leaves an empty, shredded row for
 * every key the ledger shows made that the restore lost, so its id is never made again; those lost keys are ended in
 * the ledger first (one not yet approved can't be approved, a granted one's grant is revoked), and their accounts
 * approve new keys. With your own connections to both databases (DATABASE_URL,
 * reading hl_agent_keys and aster_agent_keys; SIGNER_DATABASE_URL, as above). Run it before the signing service serves again:
 *
 *   node scripts/hl-agent-keys.js reshred          # lists the keys a restore brought back
 *   node scripts/hl-agent-keys.js reshred --yes    # shreds them again
 *
 * Clean-up of HSM keys (hsm storage), with your own Google credentials (gcloud auth application-default login): only
 * the owner may destroy keys.
 *
 *   node scripts/hl-agent-keys.js projects/P/locations/L/keyRings/hl-agents          # lists what it would destroy
 *   node scripts/hl-agent-keys.js projects/P/locations/L/keyRings/hl-agents --yes    # schedules their destruction
 *
 * It schedules destruction of the agent keys (hl-agent-<32 hex>) whose version is disabled (their grant ended, or they
 * were never approved), and of any still enabled more than 32 days after it was made (a grant lasts at most 30 days,
 * after at most a day unapproved). KMS destroys each one 30 days later; until then the owner can restore it
 * (gcloud kms keys versions restore). Google says only that destroyed versions aren't billed: run this weekly.
 */
const RING = /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/locations\/[a-z0-9-]+\/keyRings\/[A-Za-z0-9_-]{1,63}$/;
const KEY = /\/cryptoKeys\/hl-agent-[0-9a-f]{32}$/;
const MAX_AGE_MS = 32 * 86400000;
const RESTORE_LOCK_ID = 727063; // src/hyperliquid/agentKeys.js's: every approval is refused while this holds it

/**
 * Ends keys in the trade service's ledger, in one transaction: a key not yet approved ('requested', 'ready') as unused,
 * so it can't be approved (nor its fee charged); a granted one as ended, its grant revoked and its queued orders
 * cancelled. The keys' later states ('ended', 'unused', 'failed') are left as they are.
 */
// The trade service's ledgers of sealed keys, one per venue: Hyperliquid's (its envelope keys) and Aster's (all sealed).
const LEDGERS = [
  { venue: 'hyperliquid', keys: 'hl_agent_keys', sealed: "storage = 'envelope'", grants: 'hl_auto_grants', intents: 'hl_auto_intents' },
  { venue: 'aster', keys: 'aster_agent_keys', sealed: 'true', grants: 'aster_auto_grants', intents: 'aster_auto_intents' },
];

async function endInLedger(trade, keyIds, why) {
  await trade.query('BEGIN');
  try {
    for (const L of LEDGERS) {
      await trade.query(`UPDATE ${L.keys} SET status = 'unused', ended_at = now(), error = $2 WHERE key_id = ANY($1) AND ${L.sealed} AND status IN ('requested', 'ready')`, [keyIds, why]);
      const { rows: ended } = await trade.query(
        `UPDATE ${L.keys} SET status = 'ended', ended_at = now(), error = $2 WHERE key_id = ANY($1) AND ${L.sealed} AND status = 'granted' RETURNING grant_id`, [keyIds, why]);
      const grants = ended.map(r => r.grant_id).filter(Boolean);
      await trade.query(`UPDATE ${L.grants} SET status = 'revoked', ended_at = now() WHERE id = ANY($1) AND status = 'active'`, [grants]);
      await trade.query(`UPDATE ${L.intents} SET status = 'cancelled', error = $2, finished_at = now() WHERE grant_id = ANY($1) AND status = 'queued'`,
        [grants, 'Cancelled: RektBull stopped this grant\'s agent key. Nothing was sent.']);
    }
    await trade.query('COMMIT');
  } catch (err) {
    await trade.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

/**
 * Stops one agent's sealed key (signer/keystore.js): recorded in the trade service's ledger first (the key ended, its
 * grant revoked, its queued orders cancelled), then shredded in the signing service's database.
 */
async function shred(agent, flag, { url = process.env.DATABASE_URL, signerUrl = process.env.SIGNER_DATABASE_URL, log = console.log } = {}) {
  const address = String(agent || '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(address)) throw new Error('Name the agent\'s address: shred 0x…');
  if (!url || !signerUrl) throw new Error('Set DATABASE_URL and SIGNER_DATABASE_URL to your own connections to the trade service\'s and the signing service\'s databases.');
  const { Client } = require('pg');
  const c = new Client({ connectionString: signerUrl });
  await c.connect();
  try {
    const { rows: [k] } = await c.query('SELECT key_id, account_id, created_at, shredded_at FROM signer.agent_keys WHERE address = $1', [address]);
    if (!k) throw new Error(`The signing service holds no sealed key for ${address} (an HSM key is stopped by disabling its version in KMS).`);
    if (flag !== '--yes') {
      log(k.shredded_at ? `${address} (${k.key_id}, account ${k.account_id}) was already shredded at ${k.shredded_at.toISOString()}. Run again with --yes to make sure the trade service's ledger records it ended.`
        : `would shred  ${address}  ${k.key_id}  account ${k.account_id}  made ${k.created_at.toISOString()}\n\nRun again with --yes to shred it. It can't be undone: the account approves a new key to trade automatically again.`);
      return k;
    }
    // The trade service's ledger first: if the shred below fails, the trade service shreds it on its next pass.
    const trade = new Client({ connectionString: url });
    await trade.connect();
    try {
      await endInLedger(trade, [k.key_id], 'Shredded by the owner.');
    } finally {
      await trade.end();
    }
    await c.query(`UPDATE signer.agent_keys SET sealed = NULL, shredded_at = now(), shred_reason = 'the owner' WHERE address = $1 AND shredded_at IS NULL`, [address]);
    log(`Shredded ${address} (${k.key_id}, account ${k.account_id}); the trade service's ledger records it ended and its grant revoked.`);
    return k;
  } finally {
    await c.end();
  }
}

/**
 * Shreds again, in the signing service's database, every sealed key the trade service's ledger has ended: for after a
 * restore of the signing service's database, which can bring back keys shredded since the point it was restored to.
 */
/**
 * Live Aster grants whose key the signing service still holds (not lost in the restore) but whose terms it lacks, or
 * holds older ones of: the grant's own terms, as the trade service recorded them delivered, each checked against the
 * user's wallet signature again. One that doesn't check out is listed and left out (the user signs again on the page).
 */
async function asterTermsLost(trade, c, lostIds, log) {
  const asterTerms = require('../src/signer/asterTerms');
  const { rows } = await trade.query(
    `SELECT g.account_id, g.wallet, g.agent_address, g.terms, g.terms_chain_id, g.terms_signature, k.key_id
       FROM aster_auto_grants g JOIN aster_agent_keys k ON k.id = g.agent_key_id
      WHERE g.status = 'active' AND k.status = 'granted' AND k.disabled_at IS NULL AND g.terms_delivered_at IS NOT NULL`);
  const out = [];
  for (const g of rows) {
    if (lostIds.has(g.key_id)) continue;
    const agent = String(g.agent_address).toLowerCase();
    const { rows: [held] } = await c.query(`SELECT 1 FROM signer.agent_keys WHERE key_id = $1 AND venue = 'aster' AND shredded_at IS NULL`, [g.key_id]);
    if (!held) continue;
    const { rows: [cur] } = await c.query('SELECT issued_at FROM signer.aster_terms WHERE agent = $1', [agent]);
    if (cur && Number(cur.issued_at) >= Number(g.terms?.issuedAt)) continue;
    let v;
    try {
      v = asterTerms.verify({ terms: g.terms, chain_id: Number(g.terms_chain_id), signature: g.terms_signature },
        { account: g.wallet, agent, now: Math.min(Date.now(), Number(g.terms?.validUntil)) });
    } catch (err) {
      log(`not put back  the terms recorded for ${agent} (account ${g.account_id}): ${err.message}`);
      continue;
    }
    out.push({ account_id: g.account_id, account: String(g.wallet).toLowerCase(), agent, terms: v.terms, chainId: v.chainId, signature: v.signature, issuedAt: v.terms.issuedAt });
  }
  return out;
}

async function reshred(flag, { url = process.env.DATABASE_URL, signerUrl = process.env.SIGNER_DATABASE_URL, log = console.log } = {}) {
  if (!url || !signerUrl) throw new Error('Set DATABASE_URL and SIGNER_DATABASE_URL to your own connections to the trade service\'s and the signing service\'s databases.');
  const { Client } = require('pg');
  const trade = new Client({ connectionString: url });
  await trade.connect();
  const c = new Client({ connectionString: signerUrl });
  try {
    await c.connect();
    const yes = flag === '--yes';
    // Held from before the keys are read until the ledger records the lost ones ended (released when this connection
    // closes): an approval's claim waits for it, so none claims a lost key (nor is charged for one) in between, and
    // it waits for claims already under way, whose keys it then reads as granted.
    if (yes) await trade.query('SELECT pg_advisory_lock($1)', [RESTORE_LOCK_ID]);
    const ended = []; const made = [];
    for (const L of LEDGERS) {
      ended.push(...(await trade.query(`SELECT key_id FROM ${L.keys} WHERE ${L.sealed} AND status IN ('ended', 'unused', 'failed')`)).rows);
      // Every key the ledger shows the signing service made (it recorded an address for it), whatever its state now.
      made.push(...(await trade.query(`SELECT key_id, account_id, status, COALESCE(ready_at, created_at) AS made_at, $1::text AS venue FROM ${L.keys} WHERE ${L.sealed} AND address IS NOT NULL`, [L.venue])).rows);
    }
    const ids = ended.map(r => r.key_id);
    let terms = [];
    const { rows: back } = await c.query('SELECT key_id, account_id, address FROM signer.agent_keys WHERE key_id = ANY($1) AND shredded_at IS NULL ORDER BY key_id', [ids]);
    const { rows: held } = await c.query('SELECT key_id FROM signer.agent_keys WHERE key_id = ANY($1)', [made.map(r => r.key_id)]);
    const have = new Set(held.map(r => r.key_id));
    const lost = made.filter(r => !have.has(r.key_id));
    for (const k of back) log(`${yes ? 'shredding' : 'would shred'}  ${k.address}  ${k.key_id}  account ${k.account_id}`);
    for (const k of lost) log(`${yes ? 'marking shredded' : 'would mark shredded'}  ${k.key_id}  account ${k.account_id}  ${k.status}  (made, but the restore lost it)`);
    if (!yes) {
      const terms = await asterTermsLost(trade, c, new Set(lost.map(k => k.key_id)), log);
      for (const g of terms) log(`would put back  the terms account ${g.account_id} signed for ${g.agent} (issued ${new Date(g.issuedAt).toISOString()})`);
      log(`\n${back.length} sealed key(s) the trade service ended are back (of ${ids.length} it ended), ${lost.length} it made are gone, and ${terms.length} live Aster grant(s) lost their terms. Run again with --yes to shred them and put the terms back.`);
      return { back, lost, terms };
    }
    // The trade service's ledger first: a lost key not yet approved can't be approved (nor its fee charged), and a
    // granted one's grant ends now, not on its next signature.
    await endInLedger(trade, lost.map(k => k.key_id), 'Lost in a restore of the signing service\'s database.');
    await c.query('BEGIN');
    try {
      await c.query(`UPDATE signer.agent_keys SET sealed = NULL, shredded_at = now(), shred_reason = 'the owner, after a restore' WHERE key_id = ANY($1) AND shredded_at IS NULL`, [back.map(k => k.key_id)]);
      for (const k of lost) {
        // Dated when the trade service recorded it made (ready_at, just after the signing service made it), not now: it
        // counts against the signing service's day only if it was made in it (a moment longer, never shorter), so a
        // restore neither hands back the day's allowance nor fills it with older keys.
        await c.query(`INSERT INTO signer.agent_keys (key_id, venue, account_id, created_at, shredded_at, shred_reason) VALUES ($1, $4, $2, LEAST($3::timestamptz, now()), now(), 'lost in a restore') ON CONFLICT (key_id) DO NOTHING`,
          [k.key_id, String(k.account_id), k.made_at, k.venue]);
      }
      // Aster terms the restore lost, for keys it kept: the latest the user's wallet signed (the trade service's record,
      // delivered before), checked against that signature again, so a granted key isn't left without the terms that
      // let it close what it opened (#247 review).
      terms = await asterTermsLost(trade, c, new Set(lost.map(k => k.key_id)), log);
      for (const g of terms) {
        await c.query(
          `INSERT INTO signer.aster_terms (agent, account, terms, chain_id, signature, issued_at) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (agent) DO UPDATE SET terms = EXCLUDED.terms, chain_id = EXCLUDED.chain_id, signature = EXCLUDED.signature,
             issued_at = EXCLUDED.issued_at, received_at = now()
           WHERE signer.aster_terms.issued_at < EXCLUDED.issued_at AND signer.aster_terms.account = EXCLUDED.account`,
          [g.agent, g.account, JSON.stringify(g.terms), g.chainId, g.signature, g.issuedAt]);
        log(`put back  the terms account ${g.account_id} signed for ${g.agent}`);
      }
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    }
    log(`\nShredded ${back.length} again; marked ${lost.length} lost as shredded, and ended them in the trade service's ledger (their accounts approve new keys); put back ${terms.length} grant(s)' Aster terms.`);
    return { back, lost, terms };
  } finally {
    await c.end().catch(() => {});
    await trade.end();
  }
}

async function main([ring, flag, more]) {
  if (ring === 'shred') return shred(flag, more);
  if (ring === 'reshred') return reshred(flag);
  if (!RING.test(ring || '')) throw new Error('Name the key ring (projects/…/locations/…/keyRings/hl-agents), or shred 0xAGENT');
  const yes = flag === '--yes';
  const { KeyManagementServiceClient } = require('@google-cloud/kms');
  const kms = new KeyManagementServiceClient();
  const [cryptoKeys] = await kms.listCryptoKeys({ parent: ring, filter: 'labels.purpose=hl-agent' });
  const due = [];
  for (const k of cryptoKeys.filter(c => KEY.test(c.name))) {
    const [versions] = await kms.listCryptoKeyVersions({ parent: k.name });
    for (const v of versions) {
      const made = Number(v.createTime?.seconds || 0) * 1000;
      if (v.state === 'DISABLED' || (v.state === 'ENABLED' && made && Date.now() - made > MAX_AGE_MS)) due.push({ name: v.name, state: v.state, made: new Date(made).toISOString(), account: k.labels?.account });
    }
  }
  for (const d of due) console.log(`${yes ? 'destroying' : 'would destroy'}  ${d.state.padEnd(8)}  made ${d.made}  account ${d.account || '?'}  ${d.name}`);
  if (!yes) { console.log(`\n${due.length} key version(s). Run again with --yes to schedule their destruction (30 days, restorable until then).`); return; }
  for (const d of due) await kms.destroyCryptoKeyVersion({ name: d.name });
  console.log(`\nScheduled ${due.length} for destruction in 30 days.`);
}

if (require.main === module) main(process.argv.slice(2)).catch(err => { console.error(err.message); process.exit(1); });
module.exports = { main, shred, reshred };
