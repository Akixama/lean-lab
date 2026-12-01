// Solana account keys and the aligned (ABI v1) program input buffer, byte-for-byte as Agave builds it.
// Keys follow the native adapters: "program" = sha256("program-under-test"), "system" = 32 zero bytes,
// any other name = sha256(name).
import {createHash} from 'node:crypto';

export const MAX_U64 = (1n << 64n) - 1n;
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

const sha256 = s => createHash('sha256').update(s).digest();
export const PROGRAM_KEY = sha256('program-under-test');

/** A base58 string that decodes to 32 bytes is used as the address itself, as in every runner. */
export function base58Decode(text) {
  let n = 0n;
  for (const c of text) { const v = ALPHABET.indexOf(c); if (v < 0) return null; n = n * 58n + BigInt(v); }
  let hex = n.toString(16); if (hex.length % 2) hex = '0' + hex;
  const body = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex');
  let zeros = 0; for (const c of text) { if (c !== '1') break; zeros++; }
  return Buffer.concat([Buffer.alloc(zeros), body]);
}

export function keyBytes(name) {
  if (name === 'program') return PROGRAM_KEY;
  if (name === 'system') return Buffer.alloc(32);
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(name)) { const b = base58Decode(name); if (b && b.length === 32) return b; }
  return sha256(name);
}

export function base58(bytes) {
  let n = BigInt('0x' + (Buffer.from(bytes).toString('hex') || '0')), out = '';
  while (n > 0n) { out = ALPHABET[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; out = '1' + out; }
  return out;
}

const u64le = v => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };

/**
 * Serialize one instruction's input exactly as Agave's `serialize_parameters_aligned`.
 * `accounts` are instruction account metas in order: {name, owner, lamports, data (hex), signer, writable}.
 * Repeated names become duplicate markers; like a Solana message, a key's signer/writable flags are the
 * OR of every meta that names it.
 * Returns the buffer and the offset of each distinct account header (for reading results back).
 */
export function serializeInput(accounts, instructionHex) {
  const merged = new Map();
  for (const a of accounts) {
    const m = merged.get(a.name);
    merged.set(a.name, m ? {...m, signer: m.signer || a.signer, writable: m.writable || a.writable} : {...a});
  }
  const parts = [u64le(accounts.length)], headers = [], seen = new Map();
  let offset = 8;
  accounts.forEach((meta, index) => {
    if (seen.has(meta.name)) {
      const dup = Buffer.alloc(8); dup[0] = seen.get(meta.name);
      parts.push(dup); offset += 8; return;
    }
    seen.set(meta.name, index);
    const a = merged.get(meta.name), data = Buffer.from(a.data || '', 'hex');
    const head = Buffer.alloc(8); head[0] = 0xff; head[1] = a.signer ? 1 : 0; head[2] = a.writable ? 1 : 0; head[3] = 0;
    const pad = (8 - (data.length % 8)) % 8;
    const block = Buffer.concat([head, keyBytes(a.name), keyBytes(a.owner), u64le(a.lamports), u64le(data.length),
      data, Buffer.alloc(10240 + pad), u64le(0)]);
    headers.push({name: a.name, offset});
    parts.push(block); offset += block.length;
  });
  const ix = Buffer.from(instructionHex || '', 'hex');
  parts.push(u64le(ix.length), ix, PROGRAM_KEY);
  return {buffer: Buffer.concat(parts), headers};
}

/** Non-zero runs of a buffer as [offset, hex] pairs; the input is mostly realloc padding. */
export function segments(buffer) {
  const out = [];
  for (let i = 0; i < buffer.length;) {
    if (buffer[i] === 0) { i++; continue; }
    let j = i; while (j < buffer.length && (buffer[j] !== 0 || (j + 1 < buffer.length && buffer[j + 1] !== 0))) j++;
    out.push([i, buffer.subarray(i, j).toString('hex')]); i = j;
  }
  return out;
}
