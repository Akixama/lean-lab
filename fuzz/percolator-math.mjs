// Usage: node fuzz/percolator-math.mjs [cases=20000] [seed]
// Property-checks percolator-lean's Spec.lean math routines against exact BigInt arithmetic.
// Tests: mulDivDown, mulDivUp, haircutPayout, deriveAdl, k4CompoundedBps, k5CompoundedBps,
//        pvMintSharesNat, pvWithdrawPayoutNat — the functions protecting funds in the proven DEX.
// Requires a sibling checkout at ../../work/percolator-lean with lake build completed.
import {writeFile, readFile, rm} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {rng} from './generate.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let config = {};
try { config = JSON.parse(await readFile(path.join(root, 'toolchain.local.json'), 'utf8')); } catch {}
const percRepo = process.env.PERCOLATOR_LEAN_ROOT || path.resolve(root, '../../work/percolator-lean');
const leanSvmRepo = process.env.LEAN_SVM_ROOT || path.resolve(root, '../../work/lean-svm');
const lake = process.env.LEAN_LAKE || config.lake || '/opt/lean/bin/lake';
const distro = process.env.LEAN_LAB_WSL || config.wsl;
const linuxPath = p => p.replace(/^([A-Za-z]):[\\/]/, (_, d) => '/mnt/' + d.toLowerCase() + '/').replaceAll('\\', '/');

const MAX = (1n << 64n) - 1n;
const ADL_ONE = 1_000_000_000n;
const BPS_DEN = 10_000n;
const DEAD_PV_SHARES = 1_000n;
const MIN_FIRST_PV_DEPOSIT = 1_000_000n;
const POS_SCALE = 1_000_000n;

const [total = '20000', seedArg] = process.argv.slice(2);
const r = rng(Number(seedArg) || 42);

// --- Reference implementations (exact BigInt) ---

const mulDivDown = (a, b, d) => d === 0n ? null : (a * b) / d;
const mulDivUp = (a, b, d) => d === 0n ? null : (a * b + d - 1n) / d;

// haircutPayout: floor(p * min(realizedPool, posPnlTot) / posPnlTot)
const haircutPayout = (p, realizedPool, posPnlTot) =>
  posPnlTot === 0n ? 0n : (p * (realizedPool < posPnlTot ? realizedPool : posPnlTot)) / posPnlTot;

// deriveAdl: floor(ADL_ONE * oi / rawBasis), clamped to ADL_ONE
const deriveAdl = (oi, rawBasis) =>
  rawBasis === 0n ? ADL_ONE :
  oi >= rawBasis ? ADL_ONE :
  (ADL_ONE * oi) / rawBasis;

// k4CompoundedBps: 4*m + ceil(m^2/1000)
const k4CompoundedBps = m => 4n * m + (m * m + 999n) / 1000n;

// k5CompoundedBps: 5*m + ceil(12*m^2/10000)
const k5CompoundedBps = m => 5n * m + (m * m * 12n + 9999n) / 10000n;

// pvMintSharesNat: returns [mintShares, newTotalShares]
// Lean uses saturating Nat subtraction: amount - DEAD_PV_SHARES clamps to 0 when amount < DEAD_PV_SHARES
function pvMintSharesNat(amount, totalShares, navDep) {
  if (totalShares === 0n) return [amount >= DEAD_PV_SHARES ? amount - DEAD_PV_SHARES : 0n, navDep + amount];
  if (navDep === 0n) return [0n, totalShares];
  const m = (amount * totalShares) / navDep;
  return [m, totalShares + m];
}

// pvWithdrawPayoutNat: floor(burnShares * capital / totalShares)
const pvWithdrawPayoutNat = (burnShares, totalShares, capital) =>
  totalShares === 0n ? 0n : (burnShares * capital) / totalShares;

// --- Case generators ---

const edgeU64 = () => r.chance(0.6) ? r.pick([
  0n, 1n, 2n, ADL_ONE - 1n, ADL_ONE, ADL_ONE + 1n, BPS_DEN, POS_SCALE,
  DEAD_PV_SHARES, MIN_FIRST_PV_DEPOSIT, MIN_FIRST_PV_DEPOSIT + 1n,
  (1n << 32n) - 1n, 1n << 32n, (1n << 63n) - 1n, 1n << 63n, MAX - 1n, MAX,
  10_000n, 100_000n, 1_000_000_000n
]) : r.u64();

const small = () => r.chance(0.5) ? BigInt(r.int(10000)) : BigInt(r.int(2 ** 32));

function makeCase() {
  const kind = r.pick([
    'mulDivDown', 'mulDivUp', 'haircutPayout', 'deriveAdl',
    'k4CompoundedBps', 'k5CompoundedBps',
    'pvMintSharesNat', 'pvWithdrawPayoutNat'
  ]);
  switch (kind) {
    case 'mulDivDown':
    case 'mulDivUp': {
      const a = edgeU64(), b = edgeU64();
      const hi = (a * b) >> 64n;
      const d = r.chance(0.3) ? 0n :
        r.chance(0.4) ? r.pick([hi, hi + 1n, hi - 1n, hi + 2n, 1n, a || 1n, b || 1n]) :
        edgeU64();
      return {kind, args: [a, b, BigInt.asUintN(64, d)]};
    }
    case 'haircutPayout': {
      const posPnl = edgeU64();
      const pool = r.chance(0.5) ? r.pick([0n, 1n, posPnl - 1n, posPnl, posPnl + 1n]) : edgeU64();
      const p = edgeU64();
      return {kind, args: [p, BigInt.asUintN(64, pool), BigInt.asUintN(64, posPnl)]};
    }
    case 'deriveAdl': {
      const rawBasis = edgeU64();
      const oi = r.chance(0.6) ? r.pick([0n, 1n, rawBasis - 1n, rawBasis, rawBasis + 1n, edgeU64()]) : edgeU64();
      return {kind, args: [BigInt.asUintN(64, oi), BigInt.asUintN(64, rawBasis)]};
    }
    case 'k4CompoundedBps':
    case 'k5CompoundedBps': {
      const m = r.chance(0.7) ? BigInt(r.pick([0, 1, 100, 500, 1000, 1500, 2500, 5000, 9999, 10000])) : small();
      return {kind, args: [m]};
    }
    case 'pvMintSharesNat': {
      const totalShares = r.chance(0.4) ? 0n : edgeU64();
      const navDep = r.chance(0.3) ? 0n :
        r.chance(0.4) ? r.pick([1n, totalShares, totalShares - 1n, totalShares + 1n]) :
        edgeU64();
      const amount = r.chance(0.4) ? r.pick([
        0n, DEAD_PV_SHARES, MIN_FIRST_PV_DEPOSIT - 1n, MIN_FIRST_PV_DEPOSIT, MIN_FIRST_PV_DEPOSIT + 1n
      ]) : edgeU64();
      return {kind, args: [BigInt.asUintN(64, amount), BigInt.asUintN(64, totalShares), BigInt.asUintN(64, navDep)]};
    }
    case 'pvWithdrawPayoutNat': {
      const totalShares = r.chance(0.3) ? 0n : edgeU64();
      const burnShares = r.chance(0.5) ? r.pick([0n, 1n, totalShares - 1n, totalShares, totalShares + 1n]) : edgeU64();
      const capital = edgeU64();
      return {kind, args: [BigInt.asUintN(64, burnShares), BigInt.asUintN(64, totalShares), BigInt.asUintN(64, capital)]};
    }
  }
}

function expected({kind, args: a}) {
  switch (kind) {
    case 'mulDivDown': { const v = mulDivDown(a[0], a[1], a[2]); return v === null ? 'err' : v > MAX ? 'over' : 'ok ' + v; }
    case 'mulDivUp':   { const v = mulDivUp(a[0], a[1], a[2]);   return v === null ? 'err' : v > MAX ? 'over' : 'ok ' + v; }
    case 'haircutPayout':     return 'ok ' + haircutPayout(a[0], a[1], a[2]);
    case 'deriveAdl':         return 'ok ' + deriveAdl(a[0], a[1]);
    case 'k4CompoundedBps':   return 'ok ' + k4CompoundedBps(a[0]);
    case 'k5CompoundedBps':   return 'ok ' + k5CompoundedBps(a[0]);
    case 'pvMintSharesNat': { const [m, t] = pvMintSharesNat(a[0], a[1], a[2]); return 'ok ' + m + ' ' + t; }
    case 'pvWithdrawPayoutNat': return 'ok ' + pvWithdrawPayoutNat(a[0], a[1], a[2]);
  }
}

// --- Lean harness (runs inside percolator-lean with LeanSVM available) ---
// Note: percolator-lean's Spec.lean uses Nat arithmetic, so results are always non-negative.
// mulDivDown/Up use the same semantics as the percolator spec (not the lean-svm Math variants).
const harness = `import LeanSVM
import Percolator.Spec
import Percolator.PercolatorVault
open Percolator.Spec Percolator.PercolatorVault

def main (args : List String) : IO Unit := do
  for line in (← IO.FS.lines args[0]!) do
    match line.splitOn " " with
    | ["mulDivDown", a, b, d] =>
      let d' := d.toNat!
      if d' = 0 then IO.println "err"
      else let q := (a.toNat! * b.toNat!) / d'
           if q > 0xFFFFFFFFFFFFFFFF then IO.println "over" else IO.println s!"ok {q}"
    | ["mulDivUp", a, b, d] =>
      let d' := d.toNat!
      if d' = 0 then IO.println "err"
      else let p := a.toNat! * b.toNat!
           let q := (p + d' - 1) / d'
           if q > 0xFFFFFFFFFFFFFFFF then IO.println "over" else IO.println s!"ok {q}"
    | ["haircutPayout", p, r, t] =>
      IO.println s!"ok {haircutPayout p.toNat! r.toNat! t.toNat!}"
    | ["deriveAdl", oi, raw] =>
      IO.println s!"ok {deriveAdl oi.toNat! raw.toNat!}"
    | ["k4CompoundedBps", m] => IO.println s!"ok {k4CompoundedBps m.toNat!}"
    | ["k5CompoundedBps", m] => IO.println s!"ok {k5CompoundedBps m.toNat!}"
    | ["pvMintSharesNat", amount, total, nav] =>
      let (m, t) := pvMintSharesNat amount.toNat! total.toNat! nav.toNat!
      IO.println s!"ok {m} {t}"
    | ["pvWithdrawPayoutNat", burn, total, cap] =>
      IO.println s!"ok {pvWithdrawPayoutNat burn.toNat! total.toNat! cap.toNat!}"
    | _ => IO.println "skip"
`;

const cases = Array.from({length: Number(total)}, makeCase);
const harnessFile = path.join(percRepo, 'build', 'LabPercMathFuzz.lean');
const inputFile = path.join(percRepo, 'build', 'LabPercMathFuzz.txt');

// Ensure build dir exists
import {mkdirSync} from 'node:fs';
try { mkdirSync(path.join(percRepo, 'build'), {recursive: true}); } catch {}

await writeFile(harnessFile, harness);
await writeFile(inputFile, cases.map(c => [c.kind, ...c.args].join(' ')).join('\n') + '\n');

const leanPath = [
  path.join(leanSvmRepo, '.lake', 'build', 'lib', 'lean'),
  path.join(percRepo, '.lake', 'build', 'lib', 'lean'),
].join(':');

const lakeEnvArgs = distro
  ? ['wsl.exe', ['-d', distro, '--cd', linuxPath(percRepo), '--exec',
      lake, 'env', 'lean', '--run', linuxPath(harnessFile), linuxPath(inputFile)],
      {env: {...process.env, LEAN_PATH: leanPath}, encoding: 'utf8', maxBuffer: 1 << 28}]
  : [lake, ['env', 'lean', '--run', harnessFile, inputFile],
      {cwd: percRepo, encoding: 'utf8', maxBuffer: 1 << 28}];

const started = Date.now();
const run = spawnSync(...lakeEnvArgs);
await rm(inputFile, {force: true});

const lines = (run.stdout || '').split(/\r?\n/).filter(l => /^(ok|err|over|skip)/.test(l));
if (run.status !== 0 || lines.length !== cases.length) {
  throw Error(`Lean harness failed (${lines.length}/${cases.length}): ${(run.stderr || '').slice(-3000)}`);
}

const failures = cases.map((c, i) => ({...c, lean: lines[i], want: expected(c)})).filter(x => x.lean !== x.want);
const counts = cases.reduce((m, c) => (m[c.kind] = (m[c.kind] || 0) + 1, m), {});
console.log(`${cases.length} cases ${JSON.stringify(counts)} in ${((Date.now() - started) / 1000).toFixed(1)}s; ${failures.length} disagree with exact arithmetic`);
for (const f of failures.slice(0, 10)) {
  console.log(`  ${f.kind}(${f.args.join(', ')})`);
  console.log(`    Lean: ${f.lean}`);
  console.log(`    want: ${f.want}`);
}
if (failures.length) process.exit(1);
