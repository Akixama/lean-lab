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

// ---- lean-svm's own examples beyond Counter and Vault ----------------------------------------

const le = (v, n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt.asUintN(64, BigInt(v))); return b.subarray(0, n).toString('hex'); };
const U32_EDGES = [0n, 1n, 2n, 0x7fffffffn, 0x80000000n, 0x80000001n, 0xfffffffen, 0xffffffffn, 0x10000n, 0xffffn];
const edgeU32 = r => r.chance(0.7) ? r.pick(U32_EDGES) : BigInt(r.int(2 ** 32));
const mutateLen = (r, hex, p = 0.06) => r.chance(p) ? (r.chance(0.5) ? hex.slice(0, 2 * r.int(hex.length / 2)) : hex + r.bytes(1 + r.int(4))) : hex;

/** Output account: random contents so a stray or missing write shows up as a data difference. */
function outputAccount(r, name, size) {
  let data = r.bytes(size);
  if (r.chance(0.04)) data = r.bytes(r.pick([0, size - 1, size + 1, 8]));
  return {name, owner: r.chance(0.04) ? 'stranger' : 'program', lamports: '10000000', data, signer: false, writable: !r.chance(0.04)};
}

// CompilerRegression: UInt32 wraparound across bit 31, VRange promotion, inline memset,
// Nat saturation, div/mod by zero in 64 and 32 bits, shift masking, memcmp, clock and sha256.
// Newer revisions (lean-svm main) add multi-register Option/Except/struct values through outlined
// helpers and a loop that runs `natSeed` times, and grow the output account to 256 bytes. There,
// natSeed stays small, with a slice near the 200k compute-unit budget, where engines must agree on
// exactly when execution runs out.
function compilerRegressionCase(r, {source = ''} = {}) {
  const looped = source.includes('sumOptLoop'), size = /dlen == 256/.test(source) ? 256 : 224;
  const div = r.pick([0n, 1n, 2n, 3n, 999n, 1000n, 1001n, 1n << 32n, (1n << 32n) + 1n, (1n << 32n) + 1000n, 0xffffffffn, MAX_U64, r.u64(), BigInt(r.int(5000))]);
  const seed = !looped ? edgeU64(r) : r.chance(0.15) ? BigInt(r.pick([0, 1, 2, 3])) : r.chance(0.75) ? BigInt(r.int(3000)) : BigInt(5000 + r.int(60000));
  const ix = [0, 1, 2, 3, 4, 5].map(() => le(edgeU32(r), 4)).join('')
    + le(r.int(256), 1) + le(r.chance(0.3) ? r.pick([0, 255, 128, 127]) : r.int(256), 1)
    + le(seed, 8) + le(div, 8);
  return {instruction: mutateLen(r, ix), accounts: [outputAccount(r, 'out', size)]};
}

// HashCheck: sha256 of the instruction bytes (lengths around the 55/56/64-byte padding edges) and Clock.slot.
function hashCheckCase(r) {
  const len = r.chance(0.7) ? r.pick([0, 1, 31, 32, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129]) : r.int(300);
  return {instruction: r.bytes(len), accounts: [outputAccount(r, 'state', 40)]};
}

// Amm. Expected amounts are computed exactly here, so slippage limits can sit on the boundary.
const isqrt = n => { if (n < 2n) return n; let x = n, y = (x + 1n) >> 1n; while (y < x) { x = y; y = (x + n / x) >> 1n; } return x; };
const mulDiv = (a, b, d) => { if (d === 0n) return null; const q = (a * b) / d; return q > MAX_U64 ? null : q; };
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', TOKEN22 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const AMOUNT_EDGES = [0n, 1n, 2n, 3n, 1000n, 9999n, 10000n, 10001n, 0xffffffffn, 1n << 32n, (1n << 32n) + 1n, 1n << 40n, 1n << 63n, MAX_U64 - 1n, MAX_U64];
const amount = r => r.chance(0.55) ? r.pick(AMOUNT_EDGES) : r.chance(0.5) ? BigInt(r.int(2 ** 31)) : r.u64();

function poolData(r, {init = 1, fee, resA, resB, lp, bump = 254}) {
  const head = le(init, 1) + le(bump, 1) + le(r.int(10), 1) + le(r.int(10), 1) + le(fee, 2) + '0000';
  return head + keyBytes('vault-a').toString('hex') + keyBytes('vault-b').toString('hex') + le(resA, 8) + le(resB, 8) + le(lp, 8) + '00'.repeat(24);
}
const tokenProgram = r => r.chance(0.92) ? r.pick([TOKEN, TOKEN, TOKEN22]) : 'not-a-token-program';
const plain = (name, extra = {}) => ({name, owner: 'system', lamports: '10000000', data: '', signer: false, writable: false, ...extra});
// Pick a limit at, just past, or away from the exact result. `expected` null means the math itself fails.
const limit = (r, expected) => expected === null ? amount(r) : r.pick([expected, expected + 1n, expected, expected + 1n, expected - 1n, 0n, amount(r)]);

function ammCase(r) {
  const op = r.chance(0.85) ? r.pick([0, 1, 2, 2, 3]) : r.int(6);
  const fee = r.chance(0.8) ? BigInt(r.pick([0, 1, 30, 300, 999, 1000])) : BigInt(r.pick([1001, 10000, 10001, 65535, r.int(65536)]));
  const resA = amount(r), resB = amount(r), lpSup = r.chance(0.3) ? 0n : amount(r);
  const pool = {name: 'pool', owner: r.chance(0.04) ? 'stranger' : 'program', lamports: '10000000', signer: false, writable: !r.chance(0.04),
    data: poolData(r, {init: r.chance(0.94) ? 1 : 0, fee: fee & 0xffffn, resA, resB, lp: lpSup})};
  const user = plain('user', {signer: !r.chance(0.05), writable: true});
  let accounts, ix;
  if (op === 0) {
    pool.data = r.chance(0.85) ? '00'.repeat(120) : pool.data;
    accounts = [pool, plain(r.chance(0.92) ? 'vault-a' : 'vault-b'), plain('vault-b')];
    ix = '00' + le(r.int(256), 1) + le(r.int(20), 1) + le(r.int(20), 1) + le(fee, 2);
  } else if (op === 1) {
    const a = amount(r), b = amount(r);
    const expected = lpSup === 0n ? isqrt(BigInt.asUintN(64, a * b)) : (() => { const x = mulDiv(a, lpSup, resA), y = mulDiv(b, lpSup, resB); return x === null || y === null ? null : (x < y ? x : y); })();
    accounts = [user, pool, plain('mint-a'), plain('mint-b'), plain('vault-a', {writable: true}), plain('vault-b', {writable: true}),
      plain('user-a', {writable: true}), plain('user-b', {writable: true}), plain(tokenProgram(r)), plain(tokenProgram(r))];
    ix = '01' + le(a, 8) + le(b, 8) + le(limit(r, expected), 8);
  } else if (op === 2) {
    const dir = r.chance(0.9) ? r.int(2) : r.int(256), amtIn = amount(r);
    const [rin, rout] = dir === 0 ? [resA, resB] : [resB, resA];
    const after = mulDiv(amtIn, BigInt.asUintN(64, 10000n - fee), 10000n);
    const out = after === null || rin + after > MAX_U64 ? null : mulDiv(after, rout, rin + after);
    const [vin, vout] = dir === 0 ? ['vault-a', 'vault-b'] : ['vault-b', 'vault-a'];
    accounts = [user, pool, plain('pda-auth'), plain('mint-in'), plain('mint-out'), plain(vin, {writable: true}), plain(vout, {writable: true}),
      plain('user-in', {writable: true}), plain('user-out', {writable: true}), plain(tokenProgram(r)), plain(tokenProgram(r))];
    ix = '02' + le(dir, 1) + le(amtIn, 8) + le(limit(r, out), 8);
  } else {
    const burn = r.chance(0.7) && lpSup > 0n ? BigInt.asUintN(64, r.pick([lpSup, lpSup - 1n, lpSup / 2n, 1n])) : amount(r);
    const outA = mulDiv(burn, resA, lpSup), outB = mulDiv(burn, resB, lpSup);
    accounts = [user, pool, plain('pda-auth'), plain('mint-a'), plain('mint-b'), plain('vault-a', {writable: true}), plain('vault-b', {writable: true}),
      plain('user-a', {writable: true}), plain('user-b', {writable: true}), plain(tokenProgram(r)), plain(tokenProgram(r))];
    ix = '03' + le(burn, 8) + le(limit(r, outA), 8) + le(limit(r, outB), 8);
  }
  if (r.chance(0.05)) accounts = accounts.slice(0, r.int(accounts.length));
  return {instruction: mutateLen(r, ix, 0.04), accounts};
}

// Bytes that hold environment input rather than program results: the Clock sysvar copied out by
// the program. Runtimes start with different default clocks, so these bytes are not compared.
export const volatileData = {CompilerRegression: {out: [[144, 184]]}, HashCheck: {state: [[32, 40]]}};

export const generators = {Counter: counterCase, Vault: vaultCase, CompilerRegression: compilerRegressionCase, HashCheck: hashCheckCase, Amm: ammCase};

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
