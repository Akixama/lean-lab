// The reference is LiteSVM with mainnet's features as of the last `node watchtower/mainnet-features.mjs`:
// the features mainnet turned on after the LiteSVM release are turned on for it too.
import {readFile, access} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'reference', 'mainnet-features.json');

/** {slot, missing: [{name, id, slot}]} or null if the snapshot has not been taken. */
export async function mainnetFeatures() {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; }
}

/** Comma-separated feature ids for the runner's WATCHTOWER_FEATURES (the environment's, if set). */
export async function referenceFeatures() {
  if (process.env.WATCHTOWER_FEATURES !== undefined) return process.env.WATCHTOWER_FEATURES;
  return ((await mainnetFeatures())?.missing || []).map(f => f.id).join(',');
}

/** The `mainnet` suite's snapshot directory (watchtower/mainnet-programs.mjs), or '' if it is not on this machine. */
export async function mainnetSnapshot() {
  if (process.env.WATCHTOWER_MAINNET !== undefined) return process.env.WATCHTOWER_MAINNET;
  try {
    const {snapshotSlot} = JSON.parse(await readFile(path.join(path.dirname(file), 'mainnet-programs.json'), 'utf8'));
    const dir = path.join(path.dirname(file), '..', '.work', 'mainnet', String(snapshotSlot));
    await access(path.join(dir, 'cases.txt'));
    return dir;
  } catch { return ''; }
}

/** Lean Escrow's compiled program (escrow/lean_escrow.so) for the `escrow` suite, or '' if it is not built. */
export async function escrowProgram() {
  if (process.env.WATCHTOWER_ESCROW !== undefined) return process.env.WATCHTOWER_ESCROW;
  const so = path.join(path.dirname(file), '..', '..', 'escrow', 'lean_escrow.so');
  try { await access(so); return so; } catch { return ''; }
}
