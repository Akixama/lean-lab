// Seeded random case generators for the bundled programs. Values are biased toward boundaries
// (0, 1, 2^32, 2^63, UInt64 max, exact balances) where engines and specs tend to disagree.
import {keyBytes, MAX_U64} from './abi.mjs';

export function rng(seed) {
  let s = (Number(seed) >>> 0) || 1;
  const next = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  const r = {
    next,
    int: n => Math.floor(next() * n),
    chance: p => next() < p,
    pick: xs => xs[Math.floor(next() * xs.length)],
    u64: () => (BigInt(Math.floor(next() * 2 ** 32)) << 32n) | BigInt(Math.floor(next() * 2 ** 32)),
    bytes: n => Array.from({length: n}, () => Math.floor(next() * 256).toString(16).padStart(2, '0')).join(''),
  };
  return r;
}

const EDGES = [0n, 1n, 2n, 7n, 8n, 255n, 999n, 1_000_000n, 1_113_600n, 10_000_000n, (1n << 32n) - 1n, 1n << 32n,
  (1n << 63n) - 1n, 1n << 63n, MAX_U64 - 1n, MAX_U64];
const u64hex = v => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt.asUintN(64, v)); return b.toString('hex'); };
const edgeU64 = r => r.chance(0.65) ? r.pick(EDGES) : r.u64();
// Close to another value: exact, off by one, or a nearby edge. Finds equality and boundary bugs.
const near = (r, v) => BigInt.asUintN(64, r.pick([v, v + 1n, v - 1n, v / 2n, 0n, v + 1_000_000n]));

function account(r, name, base) {
  const a = {...base};
  if (r.chance(0.12)) a.owner = r.pick(['program', 'system', 'stranger']);
  if (r.chance(0.15)) a.signer = !a.signer;
  if (r.chance(0.12)) a.writable = !a.writable;
  if (r.chance(0.25)) a.lamports = edgeU64(r).toString();
  return {name, ...a};
}

function counterCase(r) {
  const value = edgeU64(r);
  let data = u64hex(value);
  if (r.chance(0.12)) data = r.chance(0.5) ? data.slice(0, 2 * r.int(8)) : data + r.bytes(1 + r.int(16));
  const counter = account(r, 'counter', {owner: 'program', lamports: '1000000', data, signer: r.chance(0.3), writable: true});
  let op = r.chance(0.8) ? r.int(4) : r.int(256);
  let ix = op.toString(16).padStart(2, '0');
  if (op === 2) ix += u64hex(r.chance(0.5) ? near(r, MAX_U64 - value) : edgeU64(r));
  if (r.chance(0.12)) ix = r.chance(0.5) ? ix.slice(0, 2 * r.int(ix.length / 2)) : ix + r.bytes(1 + r.int(12));
  let accounts = [counter];
  const shape = r.next();
  if (shape < 0.05) accounts = [];
  else if (shape < 0.10) accounts = [counter, account(r, 'extra', {owner: 'system', lamports: '1000000', data: '', signer: false, writable: false})];
  else if (shape < 0.15) accounts = [counter, {...counter, signer: r.chance(0.5), writable: r.chance(0.5)}];
  return {instruction: ix, accounts};
}

function vaultCase(r) {
  const authorityKey = keyBytes('authority').toString('hex');
  const vaultLamports = r.chance(0.6) ? r.pick([10_000_000n, 1_113_600n, 2_000_000n, 0n]) : edgeU64(r);
  const destLamports = r.chance(0.6) ? r.pick([2_000_000n, 0n, 1n]) : edgeU64(r);
  let data = r.chance(0.85) ? authorityKey : keyBytes('stranger').toString('hex');
  if (r.chance(0.1)) data = r.chance(0.5) ? data.slice(0, 2 * r.int(32)) : data + r.bytes(1 + r.int(8));
  const authority = account(r, 'authority', {owner: 'system', lamports: '1000000', data: '', signer: true, writable: false});
  const vault = account(r, 'vault', {owner: 'program', lamports: vaultLamports.toString(), data, signer: false, writable: true});
  const destination = account(r, 'destination', {owner: 'system', lamports: destLamports.toString(), data: '', signer: false, writable: true});
  const amount = r.chance(0.6) ? near(r, BigInt(vault.lamports)) : r.chance(0.5) ? near(r, MAX_U64 - BigInt(destination.lamports)) : edgeU64(r);
  let ix = u64hex(amount);
  if (r.chance(0.1)) ix = r.chance(0.5) ? ix.slice(0, 2 * r.int(8)) : ix + r.bytes(1 + r.int(8));
  let accounts = [authority, vault, destination];
  const shape = r.next();
  if (shape < 0.05) accounts = accounts.slice(0, r.int(3));
  else if (shape < 0.12) accounts = [authority, vault, {...vault, writable: r.chance(0.7)}];
  else if (shape < 0.16) accounts = [authority, vault, {...authority, writable: true}];
  else if (shape < 0.20) accounts = [{...vault, signer: true}, vault, destination];
  else if (shape < 0.24) accounts = [...accounts, account(r, 'extra', {owner: 'system', lamports: '1', data: '', signer: false, writable: true})];
  // A duplicated key carries one set of flags in a real message; keep metas consistent per name.
  return {instruction: ix, accounts};
}

export const generators = {Counter: counterCase, Vault: vaultCase};

/** Candidate simplifications of a case, used to shrink a finding to a minimal reproducer. */
export function simplifications(c) {
  const out = [], acc = c.accounts;
  acc.forEach((_, i) => out.push({...c, accounts: acc.filter((__, j) => j !== i)}));
  if (c.instruction.length) out.push({...c, instruction: c.instruction.slice(0, -2)});
  // Flags belong to one account meta; lamports, data and owner belong to the account, so they
  // change in every meta that names it (a duplicated meta only references the first).
  const set = (i, patch) => out.push({...c, accounts: acc.map((a, j) => {
    if (j === i) return {...a, ...patch};
    if (a.name !== acc[i].name) return a;
    const {signer, writable, ...shared} = patch;
    return {...a, ...shared};
  })});
  acc.forEach((a, i) => {
    for (const v of ['0', '1', '1000000']) if (BigInt(a.lamports) > BigInt(v)) set(i, {lamports: v});
    if (a.owner === 'stranger') set(i, {owner: 'system'});
    if (a.signer) set(i, {signer: false});
    if (a.data.length) set(i, {data: a.data.slice(0, -2)});
    if (/[1-9a-f]/.test(a.data)) set(i, {data: '0'.repeat(a.data.length)});
  });
  return out;
}

/** Smaller is simpler; shrinking only accepts strictly smaller cases. */
export function complexity(c) {
  return c.accounts.length * 1000 + c.instruction.length + c.accounts.reduce((n, a) =>
    n + a.data.length + (a.signer ? 2 : 0) + (a.owner === 'stranger' ? 3 : 0) + a.lamports.length, 0);
}
