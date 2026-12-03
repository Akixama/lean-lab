#!/usr/bin/env node
// Snapshot what mainnet actually runs, for Watchtower's `mainnet` suite.
//
// Reads recent finalized blocks, ranks the deployed (non-builtin) programs by how many transactions call
// them, and keeps real top-level instructions to the most-called ones: their exact data and account lists,
// the current state of every account they name, and the ELF of every program they can reach. Each signer
// is replaced by a keypair Watchtower holds (its public key is swapped inside every account's data too, so
// authority checks still line up), since nobody can sign as the original wallets.
//
//   node watchtower/mainnet-programs.mjs [--blocks 8] [--programs 15] [--per-program 20] [--rpc URL]
//
// Writes watchtower/.work/mainnet/<slot>/ (cases.txt, programs/*.so) and watchtower/reference/mainnet-programs.json.
import {writeFile, mkdir} from 'node:fs/promises';
import {createHash, createPrivateKey, createPublicKey} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const rpc = arg('--rpc', 'https://api.mainnet-beta.solana.com');
const BLOCKS = Number(arg('--blocks', 8)), PROGRAMS = Number(arg('--programs', 15)), PER_PROGRAM = Number(arg('--per-program', 20));
const MAX_ACCOUNTS = 40, MAX_DATA = 4 << 20;

// ---- base58
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58decode(s) {
  let n = 0n;
  for (const c of s) { const v = ALPHABET.indexOf(c); if (v < 0) throw Error('base58: ' + s); n = n * 58n + BigInt(v); }
  const bytes = [];
  while (n > 0n) { bytes.unshift(Number(n & 255n)); n >>= 8n; }
  for (const c of s) { if (c !== '1') break; bytes.unshift(0); }
  return Buffer.from(bytes);
}
function b58encode(buf) {
  let n = BigInt('0x' + (Buffer.from(buf).toString('hex') || '0'));
  let s = '';
  while (n > 0n) { s = ALPHABET[Number(n % 58n)] + s; n /= 58n; }
  for (const b of buf) { if (b !== 0) break; s = '1' + s; }
  return s;
}

// ---- RPC
async function call(method, params) {
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(rpc, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params})});
      if (r.status === 429) throw Error('rate limited');
      const body = await r.json();
      if (body.error) throw Error(`${method}: ${body.error.message}`);
      return body.result;
    } catch (e) {
      if (attempt >= 5 || /not available|skipped|was skipped/.test(e.message)) throw e;
      await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
}
async function accounts(keys) {
  const out = new Map();
  for (let i = 0; i < keys.length; i += 100) {
    const {value} = await call('getMultipleAccounts', [keys.slice(i, i + 100), {encoding: 'base64', commitment: 'finalized'}]);
    value.forEach((a, k) => out.set(keys[i + k], a && {owner: a.owner, lamports: a.lamports, executable: a.executable, data: Buffer.from(a.data[0], 'base64')}));
  }
  return out;
}

// Programs every runtime provides itself (builtins, precompiles, and the token programs Watchtower installs).
const PROVIDED = new Set(['11111111111111111111111111111111', 'ComputeBudget111111111111111111111111111111', 'Vote111111111111111111111111111111111111111',
  'Stake11111111111111111111111111111111111111', 'AddressLookupTab1e1111111111111111111111111', 'Ed25519SigVerify111111111111111111111111111',
  'KeccakSecp256k11111111111111111111111111111', 'Secp256r1SigVerify1111111111111111111111111', 'BPFLoaderUpgradeab1e11111111111111111111111',
  'BPFLoader2111111111111111111111111111111111', 'BPFLoader1111111111111111111111111111111111', 'LoaderV411111111111111111111111111111111111',
  'Config1111111111111111111111111111111111111', 'ZkE1Gama1Proof11111111111111111111111111111', 'NativeLoader1111111111111111111111111111111',
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', 'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo']);
const SYSVAR_OWNER = 'Sysvar1111111111111111111111111111111111111';
const KNOWN = {
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: 'Jupiter v6', pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: 'PumpSwap AMM',
  '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P': 'Pump.fun', pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ: 'Pump fees',
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: 'Orca Whirlpool', '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8': 'Raydium AMM v4',
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: 'Raydium CLMM', CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: 'Raydium CPMM',
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: 'Meteora DLMM', cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG: 'Meteora DAMM v2',
  metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s: 'Metaplex Token Metadata', dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN: 'Meteora DBC',
  SoLFiHG9TfgtdUXUjWAxi3LtvYuFyDLVhBWxdMZxyCe: 'SolFi', ZERor4xhbUycZ6gb9ntrhqscUcZmAbQDjEAtCf4hbZY: 'ZeroFi',
};

/** The name a program publishes in its embedded security.txt, if any. */
function securityName(elf) {
  const text = elf.toString('latin1');
  const start = text.indexOf('=======BEGIN SECURITY.TXT V1=======');
  if (start < 0) return null;
  const fields = text.slice(start + 35, text.indexOf('=======END SECURITY.TXT V1=======', start)).split('\0');
  const i = fields.indexOf('name');
  return i >= 0 ? fields[i + 1] : null;
}

/** The ELF behind an executable account. */
async function programElf(id, account) {
  if (account.owner === 'BPFLoaderUpgradeab1e11111111111111111111111') {
    const holder = b58encode(account.data.subarray(4, 36));
    const data = (await accounts([holder])).get(holder)?.data;
    return data ? data.subarray(45) : null;
  }
  if (account.owner === 'LoaderV411111111111111111111111111111111111') return account.data.subarray(48);
  if (account.owner.startsWith('BPFLoader')) return account.data;
  return null;
}

/** A keypair Watchtower holds in place of a signer: deterministic from the snapshot and the original key. */
function standIn(slot, key) {
  const seed = createHash('sha256').update(`watchtower ${slot} ${key}`).digest();
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  const pub = createPublicKey(createPrivateKey({key: der, format: 'der', type: 'pkcs8'})).export({format: 'jwk'}).x;
  return {seed, pubkey: b58encode(Buffer.from(pub, 'base64url'))};
}

function replaceAll(buf, from, to) {
  let out = buf, at = out.indexOf(from);
  while (at >= 0) { if (out === buf) out = Buffer.from(buf); to.copy(out, at); at = out.indexOf(from, at + 32); }
  return out;
}

// ---- 1. read blocks
const tip = await call('getSlot', [{commitment: 'finalized'}]);
const calls = new Map(); // program -> {txs, instructions: [...]}
let txCount = 0, blocks = 0;
for (let slot = tip - 32; blocks < BLOCKS && slot > tip - 32 - BLOCKS * 30; slot -= 3) {
  let block;
  try { block = await call('getBlock', [slot, {encoding: 'json', transactionDetails: 'full', rewards: false, maxSupportedTransactionVersion: 1, commitment: 'finalized'}]); } catch { continue; }
  if (!block) continue;
  blocks++;
  for (const t of block.transactions) {
    if (t.meta?.err) continue;
    txCount++;
    const m = t.transaction.message;
    const loadedW = t.meta?.loadedAddresses?.writable || [], loadedR = t.meta?.loadedAddresses?.readonly || [];
    const keys = [...m.accountKeys, ...loadedW, ...loadedR];
    const {numRequiredSignatures: sig, numReadonlySignedAccounts: roSigned, numReadonlyUnsignedAccounts: roUnsigned} = m.header;
    const statics = m.accountKeys.length;
    const writable = i => i < statics ? (i < sig ? i < sig - roSigned : i < statics - roUnsigned) : i < statics + loadedW.length;
    const seen = new Set();
    m.instructions.forEach((ix, position) => {
      const program = keys[ix.programIdIndex];
      if (PROVIDED.has(program)) return;
      let entry = calls.get(program);
      if (!entry) calls.set(program, entry = {txs: 0, instructions: []});
      if (!seen.has(program)) { entry.txs++; seen.add(program); }
      entry.instructions.push({slot, signature: t.transaction.signatures[0], position, data: b58decode(ix.data),
        metas: ix.accounts.map(i => ({key: keys[i], signer: i < sig, writable: writable(i)}))});
    });
  }
}
const ranked = [...calls].sort((a, b) => b[1].txs - a[1].txs).slice(0, PROGRAMS);
console.log(`${blocks} blocks to slot ${tip}: ${txCount} successful transactions; ${calls.size} deployed programs called directly`);

// ---- 2. pick instructions: round-robin over each program's instruction kinds (first 8 bytes)
const chosen = [];
for (const [program, entry] of ranked) {
  const kinds = new Map();
  for (const ix of entry.instructions) {
    if (ix.metas.length > MAX_ACCOUNTS) continue;
    const kind = ix.data.subarray(0, 8).toString('hex');
    if (!kinds.has(kind)) kinds.set(kind, []);
    kinds.get(kind).push(ix);
  }
  const lists = [...kinds.values()];
  const picked = [];
  for (let round = 0; picked.length < PER_PROGRAM && lists.some(l => l.length > round); round++)
    for (const l of lists) if (l[round] && picked.length < PER_PROGRAM) picked.push(l[round]);
  chosen.push(...picked.map(ix => ({program, ...ix})));
}

// ---- 3. account state and programs
const state = await accounts([...new Set(chosen.flatMap(ix => [ix.program, ...ix.metas.map(m => m.key)]))]);
const dir = path.join(here, '.work', 'mainnet', String(tip));
await mkdir(path.join(dir, 'programs'), {recursive: true});
const elfs = new Map(); // program id -> {file, sha256, size, name} or null
async function elfFor(id) {
  if (elfs.has(id)) return elfs.get(id);
  const account = state.get(id);
  let entry = null;
  if (account?.executable && !PROVIDED.has(id)) {
    const elf = await programElf(id, account);
    if (elf?.length) {
      await writeFile(path.join(dir, 'programs', id + '.so'), elf);
      entry = {file: `programs/${id}.so`, sha256: createHash('sha256').update(elf).digest('hex'), size: elf.length, name: securityName(elf)};
    }
  }
  elfs.set(id, entry);
  return entry;
}

const lines = [];
const kept = new Map();
for (const ix of chosen) {
  const own = await elfFor(ix.program);
  if (!own) continue;
  const reachable = [];
  for (const m of ix.metas) if (state.get(m.key)?.executable && !PROVIDED.has(m.key)) { const e = await elfFor(m.key); if (e) reachable.push([m.key, e]); }
  const signers = [...new Set(ix.metas.filter(m => m.signer).map(m => m.key))].map(key => ({key, ...standIn(tip, key)}));
  const rename = k => signers.find(s => s.key === k)?.pubkey ?? k;
  const swap = data => signers.reduce((d, s) => replaceAll(d, b58decode(s.key), b58decode(s.pubkey)), data);
  const installed = [...new Set(ix.metas.map(m => m.key))].filter(k => !(state.get(k)?.executable) && state.get(k)?.owner !== SYSVAR_OWNER && !PROVIDED.has(k));
  const size = installed.reduce((n, k) => n + (state.get(k)?.data.length || 0), 0);
  if (size > MAX_DATA) continue;
  const name = KNOWN[ix.program] || own.name || ix.program.slice(0, 8);
  lines.push(`D ${name} instruction ${ix.position} of ${ix.signature} (slot ${ix.slot}), data ${ix.data.subarray(0, 8).toString('hex')}`);
  lines.push(`I ${ix.program} ${ix.data.length ? ix.data.toString('hex') : '-'}`);
  for (const m of ix.metas) lines.push(`M ${rename(m.key)} ${m.signer ? 1 : 0} ${m.writable ? 1 : 0}`);
  for (const s of signers) lines.push(`S ${s.seed.toString('hex')}`);
  for (const k of installed) {
    const a = state.get(k);
    lines.push(a ? `A ${rename(k)} ${a.owner} ${a.lamports} ${a.data.length ? swap(a.data).toString('hex') : '-'}` : `X ${rename(k)}`);
  }
  for (const [id, e] of [[ix.program, own], ...reachable]) lines.push(`P ${id} ${e.file}`);
  lines.push('E');
  kept.set(ix.program, (kept.get(ix.program) || 0) + 1);
}
await writeFile(path.join(dir, 'cases.txt'), lines.join('\n') + '\n');

const summary = {
  snapshotSlot: tip, takenAt: new Date().toISOString(), rpc, blocks, transactions: txCount,
  programs: ranked.map(([id, e]) => ({id, name: KNOWN[id] || elfs.get(id)?.name || null, share: Math.round(1000 * e.txs / txCount) / 10,
    instructions: kept.get(id) || 0, elf: elfs.get(id) ? {sha256: elfs.get(id).sha256, size: elfs.get(id).size} : null})),
  cases: [...kept.values()].reduce((a, b) => a + b, 0),
};
await writeFile(path.join(here, 'reference', 'mainnet-programs.json'), JSON.stringify(summary, null, 1) + '\n');
console.log(`kept ${summary.cases} instructions to ${kept.size} programs; ${[...elfs.values()].filter(Boolean).length} program binaries`);
for (const p of summary.programs) console.log(`  ${String(p.share).padStart(5)}%  ${String(p.instructions).padStart(3)} instructions  ${p.name || p.id}`);
console.log(`snapshot: ${dir}`);
