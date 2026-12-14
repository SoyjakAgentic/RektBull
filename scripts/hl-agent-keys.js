#!/usr/bin/env node
/**
 * The owner's tools for Hyperliquid agent keys (docs/HYPERLIQUID.md, "The agent keys"). Run them with YOUR OWN
 * credentials, never a service's.
 *
 * Stopping one account at once (sealed keys, the default storage): shreds that agent's sealed key in the signing
 * service's records, so it signs nothing again and its grant ends on its next signature. Run it with your own
 * connection to the signing service's database (SIGNER_DATABASE_URL in your shell; a role allowed to update
 * signer.agent_keys):
 *
 *   node scripts/hl-agent-keys.js shred 0xAGENT          # shows the key it would shred
 *   node scripts/hl-agent-keys.js shred 0xAGENT --yes    # shreds it (for good: it can't be undone)
 *
 * After restoring the signing service's database (a backup or a point in time): a restore can bring back sealed keys
 * shredded after that point, which the trade service won't ask to shred again (it already recorded them ended). This
 * shreds again every sealed key the trade service's ledger has ended, with your own connections to both databases
 * (DATABASE_URL, reading hl_agent_keys; SIGNER_DATABASE_URL, as above). Run it before the signing service serves again:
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

/** Shreds one agent's sealed key (signer/keystore.js) in the signing service's database. */
async function shred(agent, flag, { url = process.env.SIGNER_DATABASE_URL, log = console.log } = {}) {
  const address = String(agent || '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(address)) throw new Error('Name the agent\'s address: shred 0x…');
  if (!url) throw new Error('Set SIGNER_DATABASE_URL to your own connection to the signing service\'s database.');
  const { Client } = require('pg');
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    const { rows: [k] } = await c.query('SELECT key_id, account_id, created_at, shredded_at FROM signer.agent_keys WHERE address = $1', [address]);
    if (!k) throw new Error(`The signing service holds no sealed key for ${address} (an HSM key is stopped by disabling its version in KMS).`);
    if (k.shredded_at) { log(`${address} (${k.key_id}, account ${k.account_id}) was already shredded at ${k.shredded_at.toISOString()}.`); return k; }
    if (flag !== '--yes') { log(`would shred  ${address}  ${k.key_id}  account ${k.account_id}  made ${k.created_at.toISOString()}\n\nRun again with --yes to shred it. It can't be undone: the account approves a new key to trade automatically again.`); return k; }
    await c.query(`UPDATE signer.agent_keys SET sealed = NULL, shredded_at = now(), shred_reason = 'the owner' WHERE address = $1 AND shredded_at IS NULL`, [address]);
    log(`Shredded ${address} (${k.key_id}, account ${k.account_id}). Its grant ends on its next signature; the trade service marks the key ended.`);
    return k;
  } finally {
    await c.end();
  }
}

/**
 * Shreds again, in the signing service's database, every sealed key the trade service's ledger has ended: for after a
 * restore of the signing service's database, which can bring back keys shredded since the point it was restored to.
 */
async function reshred(flag, { url = process.env.DATABASE_URL, signerUrl = process.env.SIGNER_DATABASE_URL, log = console.log } = {}) {
  if (!url || !signerUrl) throw new Error('Set DATABASE_URL and SIGNER_DATABASE_URL to your own connections to the trade service\'s and the signing service\'s databases.');
  const { Client } = require('pg');
  const trade = new Client({ connectionString: url });
  await trade.connect();
  let ended;
  try {
    ({ rows: ended } = await trade.query(`SELECT key_id FROM hl_agent_keys WHERE storage = 'envelope' AND status IN ('ended', 'unused', 'failed')`));
  } finally {
    await trade.end();
  }
  const ids = ended.map(r => r.key_id);
  const c = new Client({ connectionString: signerUrl });
  await c.connect();
  try {
    const { rows: back } = await c.query('SELECT key_id, account_id, address FROM signer.agent_keys WHERE key_id = ANY($1) AND shredded_at IS NULL ORDER BY key_id', [ids]);
    for (const k of back) log(`${flag === '--yes' ? 'shredding' : 'would shred'}  ${k.address}  ${k.key_id}  account ${k.account_id}`);
    if (flag !== '--yes') { log(`\n${back.length} sealed key(s) the trade service ended are back (of ${ids.length} it ended). Run again with --yes to shred them again.`); return back; }
    await c.query(`UPDATE signer.agent_keys SET sealed = NULL, shredded_at = now(), shred_reason = 'the owner, after a restore' WHERE key_id = ANY($1) AND shredded_at IS NULL`, [back.map(k => k.key_id)]);
    log(`\nShredded ${back.length} again.`);
    return back;
  } finally {
    await c.end();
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
