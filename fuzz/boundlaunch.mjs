// Cases for BoundLaunch, LeanPad's launchpad program (github.com/Akixama/leanpad, onchain/BoundLaunch.lean).
// It is a real lean-svm program with cross-program calls: System transfers, and SPL Token MintTo,
// SetAuthority, TransferChecked and Burn, some signed by a program-derived address. Each case is a
// plausible curve (fresh, mid-curve, graduated, migrated) with its mint and token accounts, then one
// instruction. Numbers are pushed to their edges: exact balances, the slippage bound, u64 overflow.
import {createHash} from 'node:crypto';
import {keyBytes, base58, PROGRAM_KEY, MAX_U64} from './abi.mjs';

export const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const sha256 = (...parts) => createHash('sha256').update(Buffer.concat(parts)).digest();

// ed25519: a 32-byte string is a point when (y^2 - 1) / (d y^2 + 1) is a square mod p.
const P = (1n << 255n) - 19n;
const pow = (b, e) => { let r = 1n; b %= P; while (e > 0n) { if (e & 1n) r = r * b % P; b = b * b % P; e >>= 1n; } return r; };
const D = (P - 121665n) * pow(121666n, P - 2n) % P;
export function onCurve(bytes) {
  const b = Buffer.from(bytes); b[31] &= 0x7f;
  const y = BigInt('0x' + Buffer.from(b).reverse().toString('hex')) % P;
  const u = (y * y - 1n + P) % P, v = (D * y * y + 1n) % P;
  if (u === 0n) return true;
  const x2 = u * pow(v, P - 2n) % P;
  return pow(x2, (P - 1n) / 2n) === 1n;
}
export function findProgramAddress(seeds, program) {
  for (let bump = 255; bump >= 0; bump--) {
    const h = sha256(...seeds, Buffer.from([bump]), program, Buffer.from('ProgramDerivedAddress'));
    if (!onCurve(h)) return [h, bump];
  }
  throw Error('No program address');
}

const CURVE = 'curve';
const [PDA_BYTES, BUMP] = findProgramAddress([Buffer.from('bndl'), keyBytes(CURVE)], PROGRAM_KEY);
const PDA = base58(PDA_BYTES);

const u64 = v => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt.asUintN(64, BigInt(v))); return b; };
const hex = b => Buffer.from(b).toString('hex');
const EDGES = [0n, 1n, 2n, 999n, 10_000n, 1n << 32n, (1n << 63n) - 1n, 1n << 63n, MAX_U64 - 1n, MAX_U64];
const edge = r => r.chance(0.6) ? r.pick(EDGES) : r.u64();
const near = (r, v) => BigInt.asUintN(64, r.pick([v, v + 1n, v - 1n, v / 2n, v * 2n, 0n]));
const maybe = (r, v, p = 0.06) => r.chance(p) ? (r.chance(0.5) ? edge(r) : near(r, v)) : v;

const RENT_CURVE = 2_449_920n, RENT_MINT = 1_461_600n, RENT_TOKEN = 2_039_280n;

function curveData(s) {
  const d = Buffer.alloc(224);
  d[0] = s.init; d[1] = s.bump; d[2] = s.decimals; d[3] = s.complete; d[4] = s.migrated;
  keyBytes(s.mint).copy(d, 8); keyBytes(s.creator).copy(d, 40);
  [s.vSol, s.vTok, s.realSol, s.sold, s.supply, s.feeBps, s.grad, s.fees, s.trades].forEach((v, i) => u64(v).copy(d, 72 + 8 * i));
  keyBytes(s.ata).copy(d, 144); keyBytes(s.pda).copy(d, 176);
  u64(s.pool).copy(d, 208); u64(s.burned).copy(d, 216);
  return hex(d);
}
function mintData(authority, supply, decimals = 6) {
  const d = Buffer.alloc(82);
  if (authority) { d.writeUInt32LE(1, 0); keyBytes(authority).copy(d, 4); }
  u64(supply).copy(d, 36); d[44] = decimals; d[45] = 1;
  return hex(d);
}
function tokenData(mint, owner, amount) {
  const d = Buffer.alloc(165);
  keyBytes(mint).copy(d, 0); keyBytes(owner).copy(d, 32); u64(amount).copy(d, 64); d[108] = 1;
  return hex(d);
}

/** A curve after `sold` tokens left it, following Bound.Launch's constant product. */
function state(r) {
  const vSol0 = r.chance(0.8) ? 30_000_000_000n : maybe(r, 30_000_000_000n, 1);
  const vTok0 = 1_073_000_000_000_000n, supply = 793_100_000_000_000n, pool = 279_900_000_000_000n;
  const feeBps = BigInt(r.pick([100, 100, 100, 0, 1, 99]));
  const grad = r.pick([85_000_000_000n, 500_000_000n, 1n]);
  const phase = r.pick(['fresh', 'mid', 'mid', 'mid', 'complete', 'migrated', 'migrated']);
  const frac = phase === 'fresh' ? 0n : phase === 'mid' ? BigInt(r.int(1000)) : 1000n;
  let sold = phase === 'complete' || phase === 'migrated' ? supply * BigInt(r.int(900) + 50) / 1000n : supply * frac / 1000n;
  let vTok = vTok0 - sold, vSol = (vSol0 * vTok0 + vTok - 1n) / vTok, realSol = vSol - vSol0;
  const fees = realSol * feeBps / 10000n;
  let complete = realSol >= grad || phase === 'complete' || phase === 'migrated' ? 1 : 0, migrated = 0, burned = 0n;
  if (phase === 'migrated' && realSol > 0n) {
    const tokens = realSol * vTok / vSol, held = supply + pool - sold;
    burned = held - tokens; vSol = realSol; vTok = tokens; migrated = 1;
  }
  const s = {init: 1, bump: BUMP, decimals: 6, complete, migrated, mint: 'mint', creator: 'creator', ata: 'curve-ata', pda: PDA,
    vSol, vTok, realSol, sold, supply, feeBps, grad, fees, trades: BigInt(r.int(500)), pool, burned};
  for (const k of ['vSol', 'vTok', 'realSol', 'sold', 'fees', 'grad', 'burned']) s[k] = maybe(r, s[k]);
  if (r.chance(0.03)) s.init = 0;
  if (r.chance(0.04)) s.complete ^= 1;
  if (r.chance(0.03)) s.migrated ^= 1;
  if (r.chance(0.03)) s.bump = r.int(256);
  if (r.chance(0.02)) s.pda = 'stranger';
  return s;
}

function meta(r, name, owner, lamports, data, signer, writable) {
  const a = {name, owner, lamports: String(BigInt.asUintN(64, BigInt(lamports))), data, signer, writable};
  if (r.chance(0.04)) a.signer = !a.signer;
  if (r.chance(0.04)) a.writable = !a.writable;
  if (r.chance(0.03)) a.owner = r.pick(['program', 'system', 'stranger', TOKEN]);
  return a;
}

export function boundLaunchCase(r) {
  const s = state(r);
  const held = BigInt.asUintN(64, s.supply + s.pool - s.sold - s.burned);
  const curveLamports = maybe(r, RENT_CURVE + s.realSol + s.fees);
  const curve = meta(r, CURVE, 'program', curveLamports, curveData(s), false, true);
  const pda = meta(r, PDA, 'system', 0n, '', false, false);
  const mint = meta(r, 'mint', TOKEN, RENT_MINT, mintData(null, maybe(r, s.supply + s.pool - s.burned)), false, false);
  const curveAta = meta(r, 'curve-ata', TOKEN, RENT_TOKEN, tokenData('mint', PDA, maybe(r, held)), false, true);
  const tokenProgram = {name: TOKEN, owner: 'BPFLoaderUpgradeab1e11111111111111111111111', lamports: '1', data: '', signer: false, writable: false};
  const systemProgram = {name: 'system', owner: 'NativeLoader1111111111111111111111111111111', lamports: '1', data: '', signer: false, writable: false};
  const op = r.chance(0.97) ? r.pick([1, 1, 1, 2, 2, 2, 3, 3, 4, 0]) : r.int(256);
  let ix, accounts;
  if (op === 1) {
    const userLamports = r.chance(0.7) ? 10_000_000_000n : edge(r);
    const lamportsIn = r.chance(0.5) ? BigInt(r.pick([1, 100, 10_000_000, 1_000_000_000, 50_000_000_000])) : r.chance(0.5) ? near(r, userLamports) : edge(r);
    const fee = lamportsIn * s.feeBps / 10000n, net = lamportsIn - fee;
    const out = s.vSol + net > 0n ? net * s.vTok / (s.vSol + net) : 0n;
    const minOut = r.chance(0.5) ? near(r, out) : r.chance(0.5) ? 0n : edge(r);
    ix = '01' + hex(u64(lamportsIn)) + hex(u64(minOut));
    const buyer = meta(r, 'buyer', 'system', userLamports, '', true, true);
    const buyerAta = meta(r, 'buyer-ata', TOKEN, RENT_TOKEN, tokenData('mint', 'buyer', BigInt(r.int(1000))), false, true);
    accounts = [buyer, curve, pda, mint, curveAta, buyerAta, tokenProgram, systemProgram];
  } else if (op === 2) {
    const have = r.chance(0.7) ? s.sold / BigInt(1 + r.int(4)) : edge(r);
    const tokensIn = r.chance(0.6) ? near(r, have) : edge(r);
    const gross = s.vTok + tokensIn > 0n ? tokensIn * s.vSol / (s.vTok + tokensIn) : 0n;
    const net = gross - gross * s.feeBps / 10000n;
    const minOut = r.chance(0.5) ? near(r, net) : r.chance(0.5) ? 0n : edge(r);
    ix = '02' + hex(u64(tokensIn)) + hex(u64(minOut));
    const seller = meta(r, 'seller', 'system', r.chance(0.8) ? 1_000_000n : edge(r), '', true, true);
    const sellerAta = meta(r, 'seller-ata', TOKEN, RENT_TOKEN, tokenData('mint', 'seller', have), false, true);
    accounts = [seller, curve, mint, sellerAta, curveAta, tokenProgram];
  } else if (op === 3) {
    ix = '03';
    accounts = [meta(r, 'creator', 'system', r.chance(0.8) ? 1_000_000n : edge(r), '', true, true), curve];
  } else if (op === 4) {
    ix = '04';
    accounts = [curve, pda, {...mint, writable: !r.chance(0.04)}, curveAta, tokenProgram];
  } else if (op === 0) {
    // A fresh launch: an empty curve account, a mint the PDA controls, the curve's empty token account.
    const zero = {...curve, data: '00'.repeat(r.chance(0.97) ? 224 : r.pick([0, 223, 232])), lamports: String(RENT_CURVE)};
    const freshMint = meta(r, 'mint', TOKEN, RENT_MINT, mintData(r.chance(0.95) ? PDA : 'stranger', r.chance(0.95) ? 0n : 1n), false, true);
    const freshAta = meta(r, 'curve-ata', TOKEN, RENT_TOKEN, tokenData('mint', PDA, 0n), false, true);
    const p = [s.vSol, 1_073_000_000_000_000n, s.supply, s.feeBps, s.grad, s.pool].map(v => maybe(r, v, 0.12));
    ix = '00' + (r.chance(0.95) ? BUMP : r.int(256)).toString(16).padStart(2, '0') + p.map(v => hex(u64(v))).join('');
    accounts = [meta(r, 'creator', 'system', 1_000_000_000n, '', true, true), zero, pda, freshMint, freshAta, tokenProgram];
  } else {
    ix = op.toString(16).padStart(2, '0') + r.bytes(r.int(17));
    accounts = [curve];
  }
  if (r.chance(0.05)) ix = ix.slice(0, 2 * r.int(ix.length / 2));
  const shape = r.next();
  if (shape < 0.04) accounts = accounts.slice(0, r.int(accounts.length));
  else if (shape < 0.07 && accounts.length > 1) accounts = [accounts[0], {...curve}, ...accounts.slice(2)];
  else if (shape < 0.09 && accounts.length > 1) accounts = [{...accounts[1], signer: true}, ...accounts.slice(1)];
  return {instruction: ix, accounts};
}
