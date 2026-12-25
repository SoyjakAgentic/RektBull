/**
 * Trail of Bits' Solana lints (github.com/crytic/solana-lints) on the order program, the way CI runs it:
 *
 *   SOLANA_LINTS=/path/to/solana-lints node scripts/lints.mjs      (from solana/)
 *
 * Seven lints, for the Sealevel attacks: arbitrary_cpi, bump_seed_canonicalization, insecure_account_close,
 * missing_owner_check, missing_signer_check, sysvar_get, type_cosplay. Needs, as the "solana-lints" job in
 * .github/workflows/test.yml installs them: the lints' own nightly (nightly-2025-01-09, with rustc-dev and
 * llvm-tools-preview), and cargo-dylint and dylint-link 3.5 (the dylint the lints were built for). The program's
 * dependencies ask for a newer Rust than that nightly; two library features they use are switched on for it
 * (RUSTFLAGS below), which changes nothing the lints read.
 *
 * Prints every finding; fails on any that isn't in lints.triage.json with a reviewed reason, and on a triage entry
 * that no longer matches a finding. A finding is matched by its lint, the accounts struct it's in, and its message.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, utimesSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LINTS_DIR = process.env.SOLANA_LINTS;
if (!LINTS_DIR) throw new Error('SOLANA_LINTS must name a checkout of github.com/crytic/solana-lints');
const LINTS = ['arbitrary_cpi', 'bump_seed_canonicalization', 'insecure_account_close', 'missing_owner_check', 'missing_signer_check', 'sysvar_get', 'type_cosplay'];
const TOOLCHAIN = 'nightly-2025-01-09';
const RUSTFLAGS = ['integer_sign_cast', 'const_black_box'].map(f => `-Zcrate-attr=feature(${f})`)
  .concat(['-Zcrate-attr=allow(stable_features)', '-Zcrate-attr=allow(unused_features)']).join(' ');
const SRC = 'programs/rektbull-orders/src/lib.rs';

const triage = JSON.parse(readFileSync(join(ROOT, 'lints.triage.json'), 'utf8')).accepted;
const keyOf = (lint, struct, message) => `${lint}|${struct}|${message}`;
const accepted = new Map(triage.map(t => [keyOf(t.lint, t.struct, t.message), t]));

// The struct a line is in: the last `pub struct` at or before it.
const lines = readFileSync(join(ROOT, SRC), 'utf8').split('\n');
function structAt(line) {
  for (let i = line - 1; i >= 0; i--) {
    const m = lines[i].match(/^pub struct (\w+)/);
    if (m) return m[1];
  }
  return '';
}

const seen = new Map();
for (const lint of LINTS) {
  // Touch the program, so cargo checks it again with this lint loaded (it doesn't re-check a crate it has checked).
  const now = new Date();
  utimesSync(join(ROOT, SRC), now, now);
  let out;
  try {
    out = execFileSync('cargo', [`+${TOOLCHAIN}`, 'dylint', '--path', join(LINTS_DIR, 'lints', lint), '--',
      '-p', 'rektbull-orders', '--lib', '--ignore-rust-version', '--message-format=json'],
      { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, RUSTFLAGS } });
  } catch (err) {
    throw new Error(`the ${lint} lint didn't run: ${err.message}`);
  }
  let messages = 0;
  for (const line of out.split('\n')) {
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.reason !== 'compiler-message' || !m.message?.code) continue;
    const code = m.message.code.code;
    if (code !== lint) {
      if (m.message.level === 'error') throw new Error(`the program didn't build under ${lint}: ${m.message.rendered}`);
      continue;
    }
    messages++;
    const span = m.message.spans.find(s => s.is_primary) || {};
    const struct = span.file_name === SRC ? structAt(span.line_start) : '';
    const k = keyOf(lint, struct, m.message.message);
    if (!seen.has(k)) seen.set(k, { lint, struct, message: m.message.message, at: `${span.file_name}:${span.line_start}` });
  }
  console.log(`${lint}: ${messages} finding(s)`);
}

const findings = [...seen.values()];
const open = findings.filter(f => !accepted.has(keyOf(f.lint, f.struct, f.message)));
for (const f of findings) {
  console.log(`${(accepted.has(keyOf(f.lint, f.struct, f.message)) ? 'reviewed' : 'OPEN').padEnd(9)} ${f.lint.padEnd(22)} ${f.struct}: ${f.message}  (${f.at})`);
}
const stale = triage.filter(t => !seen.has(keyOf(t.lint, t.struct, t.message)));
for (const t of stale) console.log(`stale     the triage entry ${t.lint} in ${t.struct} ("${t.message}") no longer matches a finding: remove it`);
console.log(`\n${findings.length} findings (${open.length} not reviewed), ${stale.length} stale triage entries.`);
if (open.length || stale.length) {
  if (open.length) console.error('\nFindings nobody has reviewed. Fix them, or add each to lints.triage.json with a reason a reviewer can check against the code.');
  process.exit(1);
}
