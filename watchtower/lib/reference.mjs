// The reference is LiteSVM with mainnet's features as of the last `node watchtower/mainnet-features.mjs`:
// the features mainnet turned on after the LiteSVM release are turned on for it too.
import {readFile} from 'node:fs/promises';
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
