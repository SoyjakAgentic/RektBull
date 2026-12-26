// Tests for .semgrep/rektbull.yml (semgrep --test .semgrep): each `ruleid:` line must be found, each `ok:` line not.
/* eslint-disable */
const env = require('../src/config/env');

// ruleid: rektbull-claude-only-in-ai-module
const Anthropic = require('@anthropic-ai/sdk');

// ruleid: rektbull-kms-only-in-signers
const kms = require('@google-cloud/kms');

function signer() {
  // ruleid: rektbull-no-local-private-key
  const a = new ethers.Wallet(process.env.SOME_KEY);
  // ruleid: rektbull-no-local-private-key
  const b = ethers.Wallet.fromPhrase(words);
  return [a, b];
}
function devSigner() {
  if (env.nodeEnv === 'production') throw new Error('refused in production');
  // ok: rektbull-no-local-private-key
  return new ethers.Wallet(env.devSessionKey);
}
function devSigner2() {
  // ok: rektbull-no-local-private-key
  if (env.devKey && env.nodeEnv !== 'production') return new ethers.Wallet(env.devKey);
}
function testOnlySigner() {
  // ok: rektbull-no-local-private-key
  if (env.devKey && env.nodeEnv === 'test') return new ethers.Wallet(env.devKey);
}
function notTestOnly() {
  // ruleid: rektbull-no-local-private-key
  if (env.devKey || env.nodeEnv === 'test') return new ethers.Wallet(env.devKey);
}

// ruleid: rektbull-no-card-processor
const stripe = require('stripe');

// ruleid: rektbull-no-eval
eval(code);

app.get('/a/:id', async (req, res) => {
  // ruleid: rektbull-request-into-sql, rektbull-sql-text-through-guard
  await db.query(`SELECT * FROM runs WHERE id = '${req.params.id}'`);
  // ok: rektbull-request-into-sql
  await db.query('SELECT * FROM runs WHERE id = $1', [req.params.id]);
  // ruleid: rektbull-sql-text-through-guard
  await db.query(`SELECT * FROM ${table} WHERE id = $1`, [id]);
  // ruleid: rektbull-sql-text-through-guard
  await c.query(`UPDATE accounts SET ${COLUMN[kind]} = $2 WHERE id = $1`, [id, w]);
  // ruleid: rektbull-sql-text-through-guard
  await db.query(`SELECT 1 FROM t WHERE id = $1 ${held}`, [id]);
  // ok: rektbull-sql-text-through-guard
  await db.query(`SELECT * FROM ${ident(table, TABLES)} WHERE id = $1`, [id]);
  const col = ident(COLUMN[kind], COLUMN);
  // ok: rektbull-sql-text-through-guard
  await c.query(`UPDATE accounts SET ${col} = $2 WHERE id = $1`, [id, w]);
  // ok: rektbull-sql-text-through-guard
  await db.query(`SELECT 1 FROM t WHERE id = $1 ${fixed(held, ['', 'FOR SHARE'])}`, [id]);
  // ok: rektbull-sql-text-through-guard
  await db.query(`SELECT 1 FROM t WHERE status IN ${COUNTED}`);
  // ruleid: rektbull-request-into-command-or-path
  res.sendFile(path.join(__dirname, req.params.id));
  const f = FONTS[req.params.id];
  // ok: rektbull-request-into-command-or-path
  res.sendFile(path.join(__dirname, f));
  // ruleid: rektbull-request-into-redirect
  res.redirect(req.query.next);
  // ok: rektbull-request-into-redirect
  res.redirect('/privacy');
  const link = await sponsored.follow(req.params.id);
  // ok: rektbull-request-into-redirect
  res.redirect(302, link.url);
  const hop = await lookup(req.query.to);
  // ruleid: rektbull-request-into-redirect
  res.redirect(302, hop.url);
});
