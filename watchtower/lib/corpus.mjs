// Shared by adapters that replay the exported reference corpus (Lean Client, Asymmetric Research's model):
// the corpus itself, and running commands in the target's Linux environment.
import {readFile, writeFile, mkdir, access} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {run, git} from './process.mjs';
import {referenceFeatures, mainnetSnapshot, escrowProgram} from './reference.mjs';

const watchtower = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = path.join(watchtower, '.work');
const exists = p => access(p).then(() => true, () => false);
export const linux = p => p.replace(/^([A-Za-z]):[\\/]/, (_, d) => `/mnt/${d.toLowerCase()}/`).replaceAll('\\', '/');

/** Run a command inside the target's Linux environment (WSL on Windows). */
export function inLinux(target, cwd, cmd, args, opts = {}) {
  if (process.platform !== 'win32') return run(cmd, args, {cwd, ...opts});
  return run('wsl.exe', ['-d', target.wsl, '--cd', linux(cwd), '--exec', cmd, ...args], opts);
}

/** Export (or reuse) the reference corpus for these options. */
export async function referenceCorpus({scale, suites, programs, log}) {
  if (process.env.WATCHTOWER_REFERENCE_DIR) {
    const dir = process.env.WATCHTOWER_REFERENCE_DIR;
    await access(path.join(dir, 'cases.jsonl'));
    await access(path.join(dir, 'suites.json'));
    return dir;
  }
  const runner = await readFile(path.join(watchtower, 'adapters', 'lean-svm-jit', 'watchtower_conformance.rs'));
  const features = await referenceFeatures();
  const mainnet = path.basename(await mainnetSnapshot());
  const escrowPath = await escrowProgram();
  const escrow = escrowPath ? createHash('sha256').update(await readFile(escrowPath)).digest('hex') : '';
  const key = createHash('sha256').update(runner).update(JSON.stringify({scale, suites, features, mainnet, escrow, programs: programs.map(p => path.basename(p))})).digest('hex').slice(0, 16);
  const dir = path.join(work, 'reference', key);
  if (await exists(path.join(dir, 'done'))) return dir;
  log(`  exporting the reference corpus (${key})`);
  const config = JSON.parse(await readFile(path.join(watchtower, 'targets.json'), 'utf8'));
  const host = config.targets.find(t => t.adapter === 'lean-svm-jit');
  const checkout = path.join(work, host.id);
  if (!await exists(path.join(checkout, '.git'))) await git(['clone', '--quiet', host.repo, checkout], work);
  await mkdir(dir, {recursive: true});
  const {runConformance} = await import('../adapters/lean-svm-jit/index.mjs');
  const result = await runConformance({
    target: host, checkout, out: path.join(dir, 'reference.json'), scale, suites, programs,
    targetDir: process.env.WATCHTOWER_CARGO_TARGET || path.join(work, `target-${host.id}`),
    env: {WATCHTOWER_EXPORT: dir, WATCHTOWER_EXPORT_ONLY: '1'}, log,
  });
  if (result.code !== 0) throw Error('reference export failed: ' + result.output.slice(-2000));
  await writeFile(path.join(dir, 'done'), new Date().toISOString());
  return dir;
}

