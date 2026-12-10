// Usage: node fuzz/hunt.mjs <Program> [cases=500] [seed]
//
// A compiler hunt against one lean-svm checkout, with no server. Each case runs three ways:
//   lean-spec    the program's Lean definition, evaluated with SolanaM.runEntry (no compiler)
//   litesvm      the binary `lean-svm build --certify` ships, in LiteSVM (Agave)
//   litesvm-opt  the binary a default `lean-svm build` ships (with the peephole pass), in LiteSVM
// lean-spec against litesvm checks the certified pipeline; litesvm against litesvm-opt checks the
// peephole pass that --certify skips. Every split is a finding, shrunk to a minimal case.
//
// Programs: the lean-svm examples with generators (Counter, Vault, CompilerRegression, HashCheck, Amm),
// and BoundLaunch, LeanPad's launchpad program, read from BOUNDLAUNCH_SRC.
//
// Environment: LEAN_SVM_ROOT (default ../lean-svm), LEAN_LAKE (default lake on PATH),
// LEAN_LAB_AGAVE_RUNNER (default ../lean-lab-target/release/lean-lab-agave), LEAN_LAB_RESULTS_DIR
// (default fuzz-results/hunt), BOUNDLAUNCH_SRC (default ../../outputs/bound/onchain/BoundLaunch.lean).
import {readFile, writeFile, mkdir, rm} from 'node:fs/promises';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {runCampaign} from './campaign.mjs';
import {generators} from './generate.mjs';
import {harnessSource, casesText, parseOracle} from './lean-oracle.mjs';
import {boundLaunchCase, TOKEN} from './boundlaunch.mjs';
import {HuntSetAuth, HuntCpiFail} from './cpi-repros.mjs';

generators.BoundLaunch = boundLaunchCase;
generators.HuntSetAuth = HuntSetAuth;
generators.HuntCpiFail = HuntCpiFail;
const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, '..');
const repo = path.resolve(process.env.LEAN_SVM_ROOT || path.join(root, '..', 'lean-svm'));
const lake = process.env.LEAN_LAKE || 'lake';
const runner = process.env.LEAN_LAB_AGAVE_RUNNER || path.join(root, '..', 'lean-lab-target', 'release', process.platform === 'win32' ? 'lean-lab-agave.exe' : 'lean-lab-agave');
const resultsDir = path.join(root, process.env.LEAN_LAB_RESULTS_DIR || path.join('fuzz-results', 'hunt'));
const [program = 'CompilerRegression', cases = '500', seedArg] = process.argv.slice(2);
const seed = Number(seedArg) || Math.floor(Math.random() * 1e9);
const sha = b => createHash('sha256').update(b).digest('hex');
// Accounts that are programs the runtime holds; only their keys matter to the program under test.
const PROGRAM_ACCOUNTS = new Set([TOKEN, 'system']);

function command(exe, args, {cwd = repo, input = '', timeout = 900000} = {}) {
  return new Promise(resolve => {
    let out = '', err = '';
    const p = spawn(exe, args, {cwd, windowsHide: true});
    const timer = setTimeout(() => p.kill(), timeout);
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    p.on('error', e => { clearTimeout(timer); resolve({code: -1, stdout: out, stderr: err + e.message}); });
    p.on('close', code => { clearTimeout(timer); resolve({code, stdout: out, stderr: err}); });
    p.stdin.end(input);
  });
}

async function source() {
  if (program !== 'BoundLaunch') return (await readFile(path.join(repo, 'Examples', program + '.lean'), 'utf8')).replaceAll('\r\n', '\n');
  // BoundLaunch lives in namespace BoundLaunch; the oracle calls Examples.<Program>.entrypoint.
  const src = (await readFile(process.env.BOUNDLAUNCH_SRC || path.join(root, '..', '..', 'outputs', 'bound', 'onchain', 'BoundLaunch.lean'), 'utf8')).replaceAll('\r\n', '\n');
  const moved = src.replace(/^namespace BoundLaunch$/m, 'namespace Examples.BoundLaunch').replace(/^end BoundLaunch$/m, 'end Examples.BoundLaunch');
  await writeFile(path.join(repo, 'Examples', 'BoundLaunch.lean'), moved);
  return moved;
}

async function build(src) {
  await mkdir(path.join(repo, 'build'), {recursive: true});
  const mod = 'Examples.' + program, entry = mod + '.entrypoint';
  const check = await command(lake, ['build', mod]);
  if (check.code !== 0) throw Error(`lake build ${mod} failed:\n${(check.stdout + check.stderr).slice(-3000)}`);
  const out = {};
  for (const [name, flags] of [['cert', ['--certify']], ['opt', []]]) {
    const binary = path.join(repo, 'build', `Hunt${program}.${name}.so`);
    const r = await command(lake, ['exe', 'lean-svm', 'build', mod, entry, '-o', binary, ...flags]);
    if (r.code !== 0) throw Error(`lean-svm build ${flags.join(' ')} failed:\n${(r.stdout + r.stderr).slice(-3000)}`);
    const bytes = await readFile(binary);
    out[name] = {binary, bytes: bytes.length, sha256: sha(bytes)};
  }
  return out;
}

const spec = a => `${a.name}:${a.owner}:${a.lamports}:${a.data}:${a.signer ? 's' : ''}${a.writable ? 'w' : ''}`;
const strip = report => report && {...report, accounts: report.accounts.filter(a => !PROGRAM_ACCOUNTS.has(a.name))};

async function litesvm(binary, c, engine) {
  const r = await command(runner, [], {cwd: root, input: JSON.stringify({binary, instruction: c.instruction, accounts: c.accounts.map(spec)}), timeout: 60000});
  if (r.code !== 0) throw Error(`LiteSVM runner failed: ${(r.stderr || r.stdout).slice(0, 500)}`);
  return strip({...JSON.parse(r.stdout), engine});
}

let oracleN = 0;
async function oracle(list) {
  const mod = program, harness = path.join(repo, 'build', `Hunt${program}Oracle.lean`);
  const input = path.join(repo, 'build', `Hunt${program}Oracle-${randomUUID().slice(0, 8)}.txt`);
  const runtime = await readFile(path.join(repo, 'LeanSVM', 'Runtime.lean'), 'utf8').catch(() => '');
  if (!oracleN++) await writeFile(harness, harnessSource(mod, program, {callerProgramId: /callerProgramId\s*:/.test(runtime)}));
  const cs = list.map((c, i) => ({...c, id: String(i)}));
  await writeFile(input, casesText(cs));
  try {
    const run = await command(lake, ['env', 'lean', '--run', harness, input]);
    const reports = parseOracle(run.stdout, cs);
    if (run.code !== 0 || reports.some(r => !r)) throw Error('Lean oracle failed: ' + (run.stdout + run.stderr).slice(-2000));
    return reports.map(strip);
  } finally { await rm(input, {force: true}); }
}

const src = await source();
const revision = spawnSync('git', ['-C', repo, 'rev-parse', '--short', 'HEAD'], {encoding: 'utf8'}).stdout.trim();
console.log(`lean-svm ${revision}: building ${program} twice (--certify and default)`);
const bins = await build(src);
console.log(`  certified ${bins.cert.bytes} bytes ${bins.cert.sha256.slice(0, 12)}, default ${bins.opt.bytes} bytes ${bins.opt.sha256.slice(0, 12)}`);

const exec = {
  engines: async c => ({litesvm: await litesvm(bins.cert.binary, c, 'litesvm'), 'litesvm-opt': await litesvm(bins.opt.binary, c, 'litesvm-opt')}),
  oracle,
};
let last = 0;
const state = await runCampaign({program, cases: Number(cases), seed, source: src, shrink: process.env.HUNT_SHRINK !== '0'}, exec, s => {
  if (Date.now() - last > 3000 || s.phase === 'done') { last = Date.now(); process.stdout.write(`\r${s.phase.padEnd(10)} ${s.done}/${s.total}  findings ${s.findings.length} (${s.findings.filter(f => !f.known).length} new)   `); }
});

console.log(`\n\n${state.done} cases. ${state.agreeing} with no unexplained difference. LiteSVM outcomes: ${JSON.stringify(state.outcomes)}`);
console.log(`Harness errors: ${state.harnessErrors.length}`);
for (const h of state.harnessErrors.slice(0, 3)) console.log(`  harness error: ${h.error.split('\n')[0]}`);
for (const f of state.findings) {
  console.log(`\n${f.known ? 'KNOWN' : 'NEW  '} x${f.count}  ${f.signature}`);
  if (f.label) console.log(`       ${f.label}`);
  console.log(`       outcomes: ${JSON.stringify(f.outcomes)}`);
  if (!f.known) console.log(`       minimal case: ${JSON.stringify(f.example)}`);
}
await mkdir(resultsDir, {recursive: true});
const file = path.join(resultsDir, `${program.toLowerCase()}-${seed}.json`);
await writeFile(file, JSON.stringify({...state, toolchain: {lean: '4.36.0', leanSvm: revision, litesvm: '0.18.2'}, binaries: bins}, null, 1));
console.log(`\nSaved ${path.relative(root, file)}`);
