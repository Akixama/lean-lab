#!/usr/bin/env node
// Which features are on at mainnet-beta right now, and which of them the LiteSVM release Watchtower uses as
// its reference does not turn on. Writes watchtower/reference/mainnet-features.json; the Rust runner turns the
// missing ones on (WATCHTOWER_FEATURES), so the reference is mainnet as of the snapshot's slot.
//
//   node watchtower/mainnet-features.mjs [--rpc URL]
import {readFile, writeFile, readdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const rpc = process.argv.includes('--rpc') ? process.argv[process.argv.indexOf('--rpc') + 1] : 'https://api.mainnet-beta.solana.com';
const registry = path.join(os.homedir(), '.cargo', 'registry', 'src');

/** The newest unpacked crate whose directory starts with `prefix` (a name and version, e.g. `litesvm-0.18.`). */
async function crate(prefix) {
  for (const index of await readdir(registry)) {
    const dirs = (await readdir(path.join(registry, index))).filter(d => d.startsWith(prefix));
    if (dirs.length) return path.join(registry, index, dirs.sort().pop());
  }
  throw Error(`${name} is not in the cargo registry: build the lean-svm-jit target once first`);
}

async function call(method, params) {
  const r = await fetch(rpc, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params})});
  const body = await r.json();
  if (body.error) throw Error(`${method}: ${body.error.message}`);
  return body.result;
}

const litesvm = await crate('litesvm-0.18.2');
const featureSet = await crate('agave-feature-set-4.3.');
// every feature Agave 4.3 knows: `pub mod name { declare_id!("...") }` at the top level (the nested ones
// are full inflation's votes, not runtime rules)
const all = [...(await readFile(path.join(featureSet, 'src', 'lib.rs'), 'utf8')).matchAll(/^pub mod (\w+) \{\s*solana_pubkey::declare_id!\("(\w+)"\)/gm)]
  .map(([, name, id]) => ({name, id}));
const inLitesvm = new Set([...(await readFile(path.join(litesvm, 'src', 'features.rs'), 'utf8')).matchAll(/agave_feature_set::(\w+)::ID/g)].map(m => m[1]));

const slot = await call('getSlot', [{commitment: 'finalized'}]);
const active = [];
for (let i = 0; i < all.length; i += 100) {
  const batch = all.slice(i, i + 100);
  const {value} = await call('getMultipleAccounts', [batch.map(f => f.id), {encoding: 'base64', commitment: 'finalized'}]);
  value.forEach((account, k) => {
    if (!account) return;
    const data = Buffer.from(account.data[0], 'base64');
    if (data[0] === 1) active.push({...batch[k], slot: Number(data.readBigUInt64LE(1))});
  });
}
const missing = active.filter(f => !inLitesvm.has(f.name)).sort((a, b) => a.slot - b.slot);
const extra = [...inLitesvm].filter(name => !active.some(f => f.name === name));
const out = {checkedAt: new Date().toISOString(), slot, rpc, litesvm: path.basename(litesvm), agaveFeatureSet: path.basename(featureSet),
  active: active.length, missing, notOnMainnet: extra, activeIds: active.map(f => f.id)};
await writeFile(path.join(here, 'reference', 'mainnet-features.json'), JSON.stringify(out, null, 1) + '\n');
console.log(`mainnet slot ${slot}: ${active.length} of ${all.length} Agave 4.3 features on`);
console.log(`on at mainnet, off in ${path.basename(litesvm)}: ${missing.length}`);
for (const f of missing) console.log(`  ${f.name.padEnd(48)} ${f.id}  slot ${f.slot}`);
if (extra.length) console.log(`on in LiteSVM, off at mainnet: ${extra.join(', ')}`);
