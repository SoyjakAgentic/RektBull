/**
 * Semgrep on the whole repo, the way CI runs it (the "semgrep" job in .github/workflows/security.yml):
 *
 *   node scripts/semgrep.mjs
 *
 * Needs semgrep on the PATH (pip install semgrep==<the version in security.yml>). It:
 *   1. tests RektBull's own rules (.semgrep/rektbull.yml against .semgrep/rektbull.js);
 *   2. scans with Semgrep's public rule sets (JavaScript, Node, Express, Python, Rust, Solidity, Dockerfiles,
 *      GitHub Actions, secrets) and RektBull's rules, warnings and errors only;
 *   3. fails on any finding that isn't in .semgrep/triage.json with a reviewed reason. A finding is matched by its rule,
 *      file and the code on its line, so it stays matched when lines move.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RULESETS = ['p/javascript', 'p/nodejs', 'p/expressjs', 'p/python', 'p/rust', 'p/smart-contracts', 'p/dockerfile', 'p/github-actions', 'p/secrets'];
const env = { ...process.env, SEMGREP_SEND_METRICS: 'off' };
const short = id => id.split('.').pop();
const run = ([sub, ...args]) => execFileSync('semgrep', [sub, '--metrics=off', ...args], { cwd: ROOT, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 });

// 1. RektBull's own rules must still find what they're for.
try { process.stdout.write(run(['--test', '--config', '.semgrep/rektbull.yml', '.semgrep/rektbull.js'])); } catch (err) {
  console.error(String(err.stdout || '') + String(err.stderr || err.message));
  console.error("RektBull's Semgrep rules failed their own tests (.semgrep/rektbull.js).");
  process.exit(1);
}

// 2. The scan.
const dir = mkdtempSync(join(tmpdir(), 'semgrep-'));
const out = join(dir, 'report.json');
try {
  try {
    run(['scan', ...RULESETS.flatMap(c => ['--config', c]), '--config', '.semgrep/rektbull.yml',
      '--severity', 'WARNING', '--severity', 'ERROR', '--exclude', 'test/fixtures', '--exclude', '.semgrep', '--timeout', '30', '--json', '-o', out]);
  } catch (err) {
    // A non-zero exit with a report is read below (its errors fail the run); without one, readFileSync fails.
    console.error(String(err.stderr || err.message).slice(-3000));
  }
  var report = JSON.parse(readFileSync(out, 'utf8'));
} finally { rmSync(dir, { recursive: true, force: true }); }
// Semgrep reports a rule that didn't finish on a file (a timeout, its taint analysis giving up, memory) only as a
// warning, and a finding it would have made is then simply missing. So those fail the run, naming the file and rule;
// other warnings are printed.
const INCOMPLETE = /timeout|out of memory|stack overflow|too many matches/i;
const kind = e => (Array.isArray(e.type) ? e.type[0] : String(e.type || ''));
const where = e => [e.path, e.rule_id && short(e.rule_id)].filter(Boolean).join(' ');
const failed = (report.errors || []).filter(e => e.level === 'error' || INCOMPLETE.test(kind(e)));
for (const e of report.errors || []) {
  if (!failed.includes(e)) console.log(`note     semgrep ${e.level} ${kind(e)} ${where(e)}: ${String(e.message || '').slice(0, 200)}`);
}
if (failed.length) {
  for (const e of failed) console.error(`semgrep ${e.level}: ${kind(e)} ${where(e)}: ${String(e.message || '').slice(0, 500)}`);
  console.error(`\n${failed.length} Semgrep errors, or rules that didn't finish on a file: what they would have found is unknown.`);
  process.exit(1);
}

// 3. Compare with the reviewed list.
const triage = JSON.parse(readFileSync(join(ROOT, '.semgrep/triage.json'), 'utf8')).accepted;
const keyOf = (rule, file, code) => `${rule}|${file}|${code}`;
const accepted = new Map(triage.map(t => [keyOf(t.rule, t.file, t.code), t]));
const lineOf = (file, n) => (readFileSync(join(ROOT, file), 'utf8').split('\n')[n - 1] || '').trim();
const seen = new Set();
let open = 0;
for (const r of report.results) {
  const rule = short(r.check_id); const code = lineOf(r.path, r.start.line);
  const k = keyOf(rule, r.path, code);
  seen.add(k);
  const ok = accepted.has(k);
  if (!ok) open++;
  console.log(`${(ok ? 'reviewed' : 'OPEN').padEnd(8)} ${r.extra.severity.padEnd(7)} ${rule}  ${r.path}:${r.start.line}  ${code.slice(0, 100)}`);
}
const stale = triage.filter(t => !seen.has(keyOf(t.rule, t.file, t.code)));
for (const t of stale) console.log(`stale    the triage entry ${t.rule} in ${t.file} no longer matches a finding: remove it`);
console.log(`\n${report.results.length} findings (${open} not reviewed), ${stale.length} stale triage entries.`);
if (open) {
  console.error('\nFindings nobody has reviewed. Fix them, or add each to .semgrep/triage.json with a reason a reviewer can check against the code.');
  process.exit(1);
}
if (stale.length) process.exit(1);
