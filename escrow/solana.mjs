// Minimal Solana client helpers with no dependencies: base58, keypairs (Node's ed25519), program-derived
// addresses, legacy transactions and JSON-RPC. Shared by the deploy script and the escrow tests.
import {createHash, createPrivateKey, createPublicKey, sign as edSign} from 'node:crypto';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function b58decode(s) {
  let n = 0n;
  for (const c of s) { const v = ALPHABET.indexOf(c); if (v < 0) throw Error('base58: ' + s); n = n * 58n + BigInt(v); }
  const bytes = [];
  while (n > 0n) { bytes.unshift(Number(n & 255n)); n >>= 8n; }
  for (const c of s) { if (c !== '1') break; bytes.unshift(0); }
  return Buffer.from(bytes);
}
export function b58encode(buf) {
  let n = BigInt('0x' + (Buffer.from(buf).toString('hex') || '0'));
  let s = '';
  while (n > 0n) { s = ALPHABET[Number(n % 58n)] + s; n /= 58n; }
  for (const b of buf) { if (b !== 0) break; s = '1' + s; }
  return s;
}

/** A keypair from a 32-byte seed: {seed, publicKey (Buffer), address (base58), sign(msg)}. */
export function keypair(seed) {
  const key = createPrivateKey({key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8'});
  const publicKey = Buffer.from(createPublicKey(key).export({format: 'jwk'}).x, 'base64url');
  return {seed, publicKey, address: b58encode(publicKey), sign: msg => edSign(null, msg, key)};
}

// ---- ed25519 curve check, for program-derived addresses (which must not be on the curve)
const P = 2n ** 255n - 19n;
const D = (-121665n * modInv(121666n)) % P;
function modPow(b, e) { let r = 1n; b %= P; while (e > 0n) { if (e & 1n) r = r * b % P; b = b * b % P; e >>= 1n; } return r; }
function modInv(x) { return modPow((x % P + P) % P, P - 2n); }
function onCurve(bytes) {
  const b = Buffer.from(bytes);
  b[31] &= 0x7f;
  const y = BigInt('0x' + Buffer.from(b).reverse().toString('hex'));
  if (y >= P) return false;
  const y2 = y * y % P;
  const u = (y2 - 1n + P) % P, v = (D * y2 + 1n) % P;
  const x2 = u * modInv(v) % P;
  if (x2 === 0n) return true;
  return modPow(x2, (P - 1n) / 2n) === 1n; // x² must be a square
}

export function findProgramAddress(seeds, programId) {
  for (let bump = 255; bump >= 0; bump--) {
    const h = createHash('sha256');
    for (const s of seeds) h.update(s);
    h.update(Buffer.from([bump])).update(programId).update('ProgramDerivedAddress');
    const key = h.digest();
    if (!onCurve(key)) return [key, bump];
  }
  throw Error('no program address');
}

// ---- transactions
const shortvec = n => { const out = []; do { let b = n & 0x7f; n >>= 7; if (n) b |= 0x80; out.push(b); } while (n); return Buffer.from(out); };

/**
 * A signed legacy transaction. `instructions`: [{programId (Buffer), keys: [{pubkey, isSigner, isWritable}], data}].
 * `signers`: keypairs, the first is the fee payer.
 */
export function transaction(instructions, signers, blockhash) {
  const metas = new Map();
  const add = (pubkey, isSigner, isWritable) => {
    const k = Buffer.from(pubkey).toString('hex');
    const m = metas.get(k) || {pubkey: Buffer.from(pubkey), isSigner: false, isWritable: false};
    m.isSigner ||= isSigner; m.isWritable ||= isWritable;
    metas.set(k, m);
  };
  add(signers[0].publicKey, true, true);
  for (const ix of instructions) { for (const k of ix.keys) add(k.pubkey, k.isSigner, k.isWritable); add(ix.programId, false, false); }
  const all = [...metas.values()];
  const payer = all.shift();
  const rank = m => (m.isSigner ? 0 : 2) + (m.isWritable ? 0 : 1);
  const keys = [payer, ...all.sort((a, b) => rank(a) - rank(b))];
  const index = pk => keys.findIndex(k => k.pubkey.equals(Buffer.from(pk)));
  const header = Buffer.from([keys.filter(k => k.isSigner).length, keys.filter(k => k.isSigner && !k.isWritable).length,
    keys.filter(k => !k.isSigner && !k.isWritable).length]);
  const message = Buffer.concat([
    header, shortvec(keys.length), ...keys.map(k => k.pubkey), b58decode(blockhash), shortvec(instructions.length),
    ...instructions.map(ix => Buffer.concat([Buffer.from([index(ix.programId)]), shortvec(ix.keys.length),
      Buffer.from(ix.keys.map(k => index(k.pubkey))), shortvec(ix.data.length), Buffer.from(ix.data)])),
  ]);
  const signerKeys = keys.filter(k => k.isSigner);
  const sigs = signerKeys.map(k => {
    const kp = signers.find(s => s.publicKey.equals(k.pubkey));
    if (!kp) throw Error('missing signer ' + b58encode(k.pubkey));
    return kp.sign(message);
  });
  return Buffer.concat([shortvec(sigs.length), ...sigs, message]);
}

export function rpc(url) {
  const call = async (method, params = []) => {
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(url, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params})});
      const body = await r.json().catch(() => ({error: {message: `HTTP ${r.status}`}}));
      if (!body.error) return body.result;
      if (attempt >= 4 || !/429|Too many|rate|timed out|HTTP 5/i.test(body.error.message)) throw Error(`${method}: ${body.error.message}`);
      await new Promise(res => setTimeout(res, 2000 * (attempt + 1)));
    }
  };
  return {
    call,
    blockhash: async () => (await call('getLatestBlockhash', [{commitment: 'confirmed'}])).value.blockhash,
    balance: async address => (await call('getBalance', [address, {commitment: 'confirmed'}])).value,
    rentExempt: size => call('getMinimumBalanceForRentExemption', [size]),
    account: async address => (await call('getAccountInfo', [address, {encoding: 'base64', commitment: 'confirmed'}])).value,
    /** Send and wait until confirmed; returns the signature, throws with the program logs on failure. */
    async send(tx) {
      const sig = await call('sendTransaction', [tx.toString('base64'), {encoding: 'base64', preflightCommitment: 'confirmed'}]);
      for (let i = 0; i < 60; i++) {
        const {value: [st]} = await call('getSignatureStatuses', [[sig]]);
        if (st?.err) throw Error(`${sig} failed: ${JSON.stringify(st.err)}`);
        if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return sig;
        await new Promise(res => setTimeout(res, 1000));
      }
      throw Error(`${sig} not confirmed in 60 s`);
    },
  };
}

export const SYSTEM = Buffer.alloc(32);
export const LOADER_V3 = b58decode('BPFLoaderUpgradeab1e11111111111111111111111');
export const SYSVAR_RENT = b58decode('SysvarRent111111111111111111111111111111111');
export const SYSVAR_CLOCK = b58decode('SysvarC1ock11111111111111111111111111111111');

const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
export {u32, u64};

export const createAccount = (from, to, lamports, space, owner) => ({programId: SYSTEM,
  keys: [{pubkey: from, isSigner: true, isWritable: true}, {pubkey: to, isSigner: true, isWritable: true}],
  data: Buffer.concat([u32(0), u64(lamports), u64(space), Buffer.from(owner)])});
