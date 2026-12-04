// Adapter for runtimes that expose a LiteSVM-compatible Rust API (lean-svm-jit).
// It copies the conformance runner into the checkout as an integration test, registers it in the
// crate's Cargo.toml for this build only, runs it against the checked-out commit, and restores the
// checkout afterwards. The runner itself lives next to this file.
import {copyFile, readFile, writeFile, rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {run} from '../../lib/process.mjs';
import {referenceFeatures, mainnetSnapshot, escrowProgram} from '../../lib/reference.mjs';

const RUNNER = fileURLToPath(new URL('./watchtower_conformance.rs', import.meta.url));
const TEST = 'watchtower_conformance';

export async function runConformance({target, checkout, targetDir, out, scale = 1, suites, programs = [], env: extraEnv = {}, log = () => {}}) {
  const crate = path.join(checkout, target.crate);
  const testFile = path.join(crate, 'tests', TEST + '.rs');
  const cargoToml = path.join(crate, 'Cargo.toml');
  const originalToml = await readFile(cargoToml, 'utf8');
  await copyFile(RUNNER, testFile);
  await writeFile(cargoToml, originalToml.trimEnd() + `\n\n[[test]]\nname = "${TEST}"\nrequired-features = ["litesvm-compat"]\n`);
  try {
    const env = {
      ...process.env,
      CARGO_TARGET_DIR: targetDir,
      WATCHTOWER_OUT: out,
      WATCHTOWER_SCALE: String(scale),
      WATCHTOWER_FEATURES: await referenceFeatures(),
      WATCHTOWER_MAINNET: await mainnetSnapshot(),
      WATCHTOWER_ESCROW: await escrowProgram(),
      ...(suites ? {WATCHTOWER_SUITES: suites.join(',')} : {}),
      ...(programs.length ? {WATCHTOWER_PROGRAMS: programs.join(';')} : {}),
      ...extraEnv,
    };
    const toolchain = target.toolchain ? [`+${target.toolchain}`] : [];
    const result = await run('cargo', [...toolchain, 'test', '--release', '--test', TEST, '--', '--nocapture'], {cwd: crate, env, timeout: 60 * 60 * 1000, onLine: log});
    return result;
  } finally {
    await writeFile(cargoToml, originalToml);
    await rm(testFile, {force: true});
  }
}
