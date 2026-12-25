/**
 * Medusa (Trail of Bits' coverage-guided fuzzer) on the invariant suites, test/*.invariant.t.sol: the same handlers
 * and the same invariants Hardhat's fuzzer runs, explored by a second engine that keeps the call sequences reaching
 * new code and builds on them.
 *
 *   node scripts/medusa.mjs write            writes fuzz/medusa/<Suite>Medusa.sol and <Suite>.json from the suites,
 *                                            and fuzz/test/'s link to each suite
 *   node scripts/medusa.mjs check            fails if those files aren't what `write` makes, or if fuzz.yml's matrix
 *                                            doesn't name every suite (CI)
 *   node scripts/medusa.mjs run <Suite> [s]  fuzzes one suite for s seconds (default the config's); fails on any
 *                                            broken property
 *
 * Each harness inherits its suite, runs its setUp() in the constructor, forwards every handler step and turns each
 * invariant_X into a property_X Medusa checks after every call. `run` needs medusa, crytic-compile and Foundry's
 * forge on the PATH (CI pins their versions: .github/workflows/fuzz.yml) and builds with fuzz/foundry.toml.
 */
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync, lstatSync, readlinkSync, symlinkSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'fuzz', 'medusa');
// Foundry's root is fuzz/ (fuzz/foundry.toml), and every source must be inside it: fuzz/contracts and fuzz/node_modules
// are links to ../, and fuzz/test holds a link to each invariant suite (only those, not the JavaScript tests).
const LINKS = join(ROOT, 'fuzz', 'test');
const SECONDS = 300; // a run on a pull request; the weekly run passes more

/** The body of `contract Name ... { ... }` in src (braces balanced; the suites have no braces in strings). */
function body(src, name) {
  const m = new RegExp(`\\ncontract ${name}\\b[^{]*\\{`).exec(src);
  if (!m) throw new Error(`no contract ${name}`);
  let depth = 1;
  let i = m.index + m[0].length;
  const start = i;
  for (; depth > 0; i++) {
    if (i >= src.length) throw new Error(`contract ${name} never closes`);
    if (src[i] === '{') depth++;
    else if (src[i] === '}') depth--;
  }
  return src.slice(start, i - 1);
}

/** What a suite's harness needs: its pragma, its contracts, its handler's steps and its invariants. */
export function suite(file) {
  const src = readFileSync(join(ROOT, 'test', file), 'utf8');
  const name = file.replace(/\.invariant\.t\.sol$/, '');
  const pragma = /^pragma solidity [^;]+;/m.exec(src)?.[0];
  const test = /\ncontract (\w+InvariantTest) is Test\b/.exec(src)?.[1];
  if (!pragma || !test) throw new Error(`${file}: no pragma or no *InvariantTest contract`);
  const testBody = body(src, test);
  const handlerType = /\n\s+(\w+)\s+(?:internal\s+|public\s+)?handler\s*;/.exec(testBody)?.[1];
  if (!handlerType) throw new Error(`${file}: ${test} has no handler`);
  const steps = [];
  for (const m of body(src, handlerType).matchAll(/function (\w+)\(([^)]*)\)([^{;]*)[{;]/g)) {
    const [, fn, params, mods] = m;
    if (!/\bexternal\b/.test(mods) || /\b(view|pure)\b/.test(mods)) continue;
    const args = params.split(',').map(p => p.trim()).filter(Boolean).map((p, i) => {
      const [type, ...rest] = p.split(/\s+/);
      if (rest.some(r => ['memory', 'calldata', 'storage'].includes(r))) throw new Error(`${file}: ${fn} takes ${p}`);
      return { type, name: `a${i}` };
    });
    steps.push({ fn, args });
  }
  const invariants = [...testBody.matchAll(/function invariant_(\w+)\(\)\s+(?:public|external)/g)].map(m => m[1]);
  if (!steps.length || !invariants.length) throw new Error(`${file}: no handler steps or no invariants`);
  return { file, name, pragma, test, steps, invariants };
}

export function suites() {
  return readdirSync(join(ROOT, 'test')).filter(f => f.endsWith('.invariant.t.sol')).sort().map(suite);
}

const sig = s => `${s.fn}(${s.args.map(a => a.type).join(',')})`;

export function harness(s) {
  const lines = [
    '// SPDX-License-Identifier: MIT',
    `// Made by scripts/medusa.mjs from test/${s.file}: don't edit (node scripts/medusa.mjs write).`,
    s.pragma,
    '',
    `import {${s.test}} from "../test/${s.file}";`, // fuzz/test/<suite> is a link to it (LINKS)
    '',
    `/// ${s.test} for Medusa: the handler's steps, and each invariant as a property checked after every call.`,
    `contract ${s.name}Medusa is ${s.test} {`,
    '    constructor() {',
    '        setUp();',
    '    }',
    '',
  ];
  for (const st of s.steps) {
    const params = st.args.map(a => `${a.type} ${a.name}`).join(', ');
    lines.push(`    function ${st.fn}(${params}) external {`, `        handler.${st.fn}(${st.args.map(a => a.name).join(', ')});`, '    }', '');
  }
  for (const inv of s.invariants) {
    lines.push(`    function property_${inv}() external returns (bool) {`,
      `        try this.invariant_${inv}() {`, '            return true;', '        } catch {', '            return false;', '        }', '    }', '');
  }
  lines.pop();
  lines.push('}', '');
  return lines.join('\n');
}

export function config(s) {
  const target = `${s.name}Medusa`;
  return JSON.stringify({
    fuzzing: {
      workers: 4,
      workerResetLimit: 50,
      timeout: SECONDS,
      testLimit: 0,
      shrinkLimit: 5000,
      callSequenceLength: 100,
      pruneFrequency: 5,
      corpusDirectory: `medusa-corpus/${s.name}`,
      coverageEnabled: true, // Medusa's guide (and it fails with it off)
      coverageFormats: [],
      coverageExclusions: [],
      revertReporterEnabled: false,
      targetContracts: [target],
      predeployedContracts: {},
      targetContractsBalances: [],
      constructorArgs: {},
      deployerAddress: '0x30000',
      senderAddresses: ['0x10000', '0x20000', '0x30000'],
      // The handlers move the clock themselves (wait, waitDays): between calls only a second and a block.
      blockNumberDelayMax: 1,
      blockTimestampDelayMax: 1,
      transactionGasLimit: 30000000,
      testing: {
        stopOnFailedTest: false,
        stopOnFailedContractMatching: false,
        stopOnNoTests: true,
        testAllContracts: false,
        testViewMethods: false,
        verbosity: 1,
        assertionTesting: { enabled: false },
        propertyTesting: { enabled: true, testPrefixes: ['property_'] },
        optimizationTesting: { enabled: false, testPrefixes: ['optimize_'] },
        // Only the handler's steps: not setUp, the suite's own tests or forge-std's helpers.
        targetFunctionSignatures: s.steps.map(st => `${target}.${sig(st)}`),
        excludeFunctionSignatures: [],
      },
      chainConfig: {
        codeSizeCheckDisabled: true,
        cheatCodes: { cheatCodesEnabled: true, enableFFI: false },
        skipAccountChecks: true,
      },
    },
    compilation: {
      platform: 'crytic-compile',
      platformConfig: { target: '.', solcVersion: '', exportDirectory: '', args: ['--foundry-compile-all', '--foundry-out-directory', 'out-forge'] },
    },
    slither: { useSlither: false, cachePath: 'slither_results.json', args: [] },
    logging: { level: 'info', logDirectory: '', noColor: true },
  }, null, 2) + '\n';
}

const linkTarget = s => join('..', '..', 'test', s.file);

/** The suites' links in fuzz/test/ that are missing, point elsewhere, or are left over. */
function staleLinks() {
  const want = new Map(suites().map(s => [s.file, linkTarget(s)]));
  const have = existsSync(LINKS) ? readdirSync(LINKS) : [];
  const bad = have.filter(f => {
    const p = join(LINKS, f);
    return !want.has(f) || !lstatSync(p).isSymbolicLink() || readlinkSync(p) !== want.get(f);
  });
  const missing = [...want.keys()].filter(f => !have.includes(f));
  return [...bad, ...missing].map(f => join(LINKS, f));
}

function files() {
  return suites().flatMap(s => [[join(OUT, `${s.name}Medusa.sol`), harness(s)], [join(OUT, `${s.name}.json`), config(s)]]);
}

function run(name, seconds) {
  const cfg = join('fuzz', 'medusa', `${name}.json`);
  if (!existsSync(join(ROOT, cfg))) throw new Error(`no ${cfg}: one of ${suites().map(s => s.name).join(', ')}`);
  const args = ['fuzz', '--config', cfg, '--no-color'];
  if (seconds) args.push('--timeout', String(seconds));
  const child = spawn('medusa', args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', d => { out += d; process.stdout.write(d); });
  child.on('close', code => {
    // A broken property is "[FAILED] Property Test: ..."; Medusa's own exit code says so too, and a run that
    // tested nothing (no properties found, a failed build) fails as well.
    const failed = /\[FAILED\]/.test(out);
    const passed = (out.match(/\[PASSED\]/g) || []).length;
    if (code !== 0 || failed || passed === 0) {
      console.error(`\nmedusa ${name}: ${failed ? 'a property broke' : passed === 0 ? 'no property was checked' : `exited with ${code}`}`);
      process.exit(1);
    }
    console.log(`\nmedusa ${name}: ${passed} properties held`);
  });
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'write') {
  mkdirSync(OUT, { recursive: true });
  for (const [path, text] of files()) writeFileSync(path, text);
  mkdirSync(LINKS, { recursive: true });
  for (const f of readdirSync(LINKS)) rmSync(join(LINKS, f));
  for (const s of suites()) symlinkSync(linkTarget(s), join(LINKS, s.file));
} else if (cmd === 'check') {
  const stale = files().filter(([path, text]) => !existsSync(path) || readFileSync(path, 'utf8') !== text).map(([p]) => p);
  const made = new Set(files().map(([p]) => p));
  // Medusa's own output (its corpus, crytic-compile's export) is ignored by git; only harnesses and configs count.
  const extra = existsSync(OUT) ? readdirSync(OUT).filter(f => /\.(sol|json)$/.test(f)).map(f => join(OUT, f)).filter(p => !made.has(p)) : [];
  stale.push(...staleLinks());
  if (stale.length || extra.length) {
    console.error(`fuzz/medusa/ is out of step with test/*.invariant.t.sol: run node scripts/medusa.mjs write\n${[...stale, ...extra].join('\n')}`);
    process.exit(1);
  }
  // CI fuzzes the suites its matrix names: every suite, and no other.
  const workflow = readFileSync(join(ROOT, '..', '.github', 'workflows', 'fuzz.yml'), 'utf8');
  const matrix = /^\s+suite:\s*\[([^\]]*)\]/m.exec(workflow)?.[1].split(',').map(x => x.trim()).filter(Boolean).sort();
  const names = suites().map(s => s.name).sort();
  if (!matrix || matrix.join() !== names.join()) {
    console.error(`.github/workflows/fuzz.yml's medusa matrix (${matrix?.join(', ') || 'not found'}) must name every suite: ${names.join(', ')}`);
    process.exit(1);
  }
} else if (cmd === 'run' && rest[0]) {
  run(rest[0], rest[1] ? Number(rest[1]) : 0);
} else if (import.meta.url === `file://${process.argv[1]}`) {
  console.error('usage: node scripts/medusa.mjs write | check | run <Suite> [seconds]');
  process.exit(2);
}
