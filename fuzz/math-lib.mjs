// Usage: node fuzz/math-lib.mjs [cases=20000] [seed]
// Property-checks lean-svm's LeanSVM.Math routines, evaluated in Lean exactly as programs call them,
// against exact BigInt arithmetic: isqrt64 = floor(sqrt x); mulDiv64 = floor(a*b/d) or
// ArithmeticOverflow when d = 0 or the quotient exceeds UInt64; mulDiv64Ceil likewise with ceiling.
import {writeFile, readFile, rm} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {rng} from './generate.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let config = {};
try { config = JSON.parse(await readFile(path.join(root, 'toolchain.local.json'), 'utf8')); } catch {}
const repo = process.env.LEAN_SVM_ROOT || path.resolve(root, '../../work/lean-svm');
const lake = process.env.LEAN_LAKE || config.lake || 'lake', distro = process.env.LEAN_LAB_WSL || config.wsl;
const linuxPath = p => p.replace(/^([A-Za-z]):[\\/]/, (_, d) => '/mnt/' + d.toLowerCase() + '/').replaceAll('\\', '/');

const MAX = (1n << 64n) - 1n, OVERFLOW = String(24n << 32n);
const [total = '20000', seedArg] = process.argv.slice(2);
const r = rng(Number(seedArg) || 7);

const isqrt = n => { if (n < 2n) return n; let x = n, y = (x + 1n) >> 1n; while (y < x) { x = y; y = (x + n / x) >> 1n; } return x; };
const u64 = () => r.chance(0.5) ? r.u64() : r.u64() >> BigInt(r.int(64));
const edge = () => r.pick([0n, 1n, 2n, 3n, 0xffffffffn, 1n << 32n, (1n << 32n) + 1n, (1n << 63n) - 1n, 1n << 63n, MAX - 1n, MAX, (1n << 48n) - 1n, 1n << 48n, 0xffffn, 1n << 16n]);
const val = () => r.chance(0.4) ? edge() : u64();

function makeCase() {
  const kind = r.pick(['isqrt', 'muldiv', 'muldivceil']);
  if (kind === 'isqrt') {
    // Perfect squares and their neighbours, plus the initial-guess bucket boundaries.
    const k = r.chance(0.6) ? BigInt(r.int(2 ** 32)) : BigInt(r.pick([255, 256, 65535, 65536, 16777215, 16777216, 4294967295]));
    const x = r.chance(0.7) ? BigInt.asUintN(64, k * k + BigInt(r.pick([-1, 0, 1]))) : val();
    return {kind, args: [x]};
  }
  const a = val(), b = val(), hi = (a * b) >> 64n;
  // Denominators on both sides of the "quotient fits in 64 bits" boundary, and exact divisors.
  const d = BigInt.asUintN(64, r.pick([hi, hi + 1n, hi - 1n, hi + 2n, 1n, 0n, a || 1n, b || 1n, val(), val()]));
  return {kind, args: [a, b, d]};
}

function expected({kind, args}) {
  if (kind === 'isqrt') return 'ok ' + isqrt(args[0]);
  const [a, b, d] = args;
  if (d === 0n) return 'err ' + OVERFLOW;
  if (a === 0n || b === 0n) return 'ok 0';
  const p = a * b, q = p / d;
  if (q > MAX) return 'err ' + OVERFLOW;
  if (kind === 'muldiv') return 'ok ' + q;
  const c = p % d === 0n ? q : q + 1n;
  return c > MAX ? 'err ' + OVERFLOW : 'ok ' + c;
}

const harness = `import LeanSVM
open LeanSVM

def run (m : SolanaM UInt64) : String :=
  match m SvmState.empty with
  | .ok v _ => s!"ok {v}"
  | .err c _ => s!"err {c}"

def main (args : List String) : IO Unit := do
  for line in (← IO.FS.lines args[0]!) do
    match line.splitOn " " with
    | ["isqrt", x] => IO.println s!"ok {LeanSVM.Math.isqrt64 x.toNat!.toUInt64}"
    | ["muldiv", a, b, d] => IO.println (run (LeanSVM.Math.mulDiv64 a.toNat!.toUInt64 b.toNat!.toUInt64 d.toNat!.toUInt64))
    | ["muldivceil", a, b, d] => IO.println (run (LeanSVM.Math.mulDiv64Ceil a.toNat!.toUInt64 b.toNat!.toUInt64 d.toNat!.toUInt64))
    | _ => IO.println "skip"
`;

const cases = Array.from({length: Number(total)}, makeCase);
const file = path.join(repo, 'build', 'LabMathFuzz.lean'), input = path.join(repo, 'build', 'LabMathFuzz.txt');
await writeFile(file, harness);
await writeFile(input, cases.map(c => [c.kind, ...c.args].join(' ')).join('\n') + '\n');
const started = Date.now();
const run = distro
  ? spawnSync('wsl.exe', ['-d', distro, '--cd', linuxPath(repo), '--exec', lake, 'env', 'lean', '--run', linuxPath(file), linuxPath(input)], {encoding: 'utf8', maxBuffer: 1 << 28})
  : spawnSync(lake, ['env', 'lean', '--run', file, input], {cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28});
await rm(input, {force: true});
const lines = run.stdout.split(/\r?\n/).filter(l => l.startsWith('ok') || l.startsWith('err') || l === 'skip');
if (run.status !== 0 || lines.length !== cases.length) throw Error(`Lean harness failed (${lines.length}/${cases.length}): ${(run.stderr || '').slice(-2000)}`);

const failures = cases.map((c, i) => ({...c, lean: lines[i], want: expected(c)})).filter(x => x.lean !== x.want);
const counts = cases.reduce((m, c) => (m[c.kind] = (m[c.kind] || 0) + 1, m), {});
console.log(`${cases.length} cases ${JSON.stringify(counts)} in ${((Date.now() - started) / 1000).toFixed(1)}s; ${failures.length} disagree with exact arithmetic`);
for (const f of failures.slice(0, 10)) console.log(`  ${f.kind}(${f.args.join(', ')}): Lean ${f.lean}, exact ${f.want}`);
