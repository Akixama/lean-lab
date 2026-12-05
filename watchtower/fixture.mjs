import {createHash, createPrivateKey, createPublicKey} from 'node:crypto';
import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';

const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function decode58(value) {
  if (typeof value !== 'string' || !value.length || value.length > 44) throw Error('Invalid Solana address');
  let n = 0n;
  for (const c of value) { const i = alphabet.indexOf(c); if (i < 0) throw Error('Invalid Solana address'); n = n * 58n + BigInt(i); }
  const bytes = [];
  while (n) { bytes.unshift(Number(n & 255n)); n >>= 8n; }
  for (const c of value) { if (c !== '1') break; bytes.unshift(0); }
  if (bytes.length !== 32) throw Error('Solana addresses must decode to 32 bytes');
  return Buffer.from(bytes);
}
function encode58(bytes) {
  let n = BigInt('0x' + (Buffer.from(bytes).toString('hex') || '0')), out = '';
  while (n) { out = alphabet[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b) break; out = '1' + out; }
  return out;
}
const hex = (v, max, label) => {
  if (typeof v !== 'string' || v.length > max * 2 || !/^(?:[0-9a-f]{2})*$/.test(v)) throw Error(`${label} must be lowercase hex, at most ${max} bytes`);
  return v;
};
const u64 = v => typeof v === 'string' && /^\d{1,20}$/.test(v) && BigInt(v) <= 18446744073709551615n;
const address = v => { decode58(v); return v; };
const elf = v => {
  if (typeof v !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(v)) throw Error('Program binary must be base64');
  const b = Buffer.from(v, 'base64');
  if (b.length < 20 || b.length > 4_000_000 || b.toString('ascii', 0, 4) !== '\x7fELF' || b.readUInt16LE(18) !== 247) throw Error('Program binary must be a Solana sBPF ELF up to 4 MB');
  return b;
};

export function validateFixture(raw) {
  if (!raw || raw.schema !== 'lean-lab/replay-1') throw Error('Expected schema lean-lab/replay-1');
  const label = String(raw.label || '').trim();
  if (!label || label.length > 100 || /[\r\n]/.test(label)) throw Error('Give the fixture a short label');
  const ix = raw.instruction;
  if (!ix || !Array.isArray(ix.accounts) || ix.accounts.length > 40) throw Error('Instruction needs at most 40 account metas');
  const instruction = {programId: address(ix.programId), data: hex(ix.data, 1232, 'Instruction data'), accounts: ix.accounts.map(m => ({key: address(m.key), signer: m.signer === true, writable: m.writable === true}))};
  if (!Array.isArray(raw.accounts) || raw.accounts.length > 40) throw Error('Snapshot needs at most 40 accounts');
  const seen = new Set();
  const accounts = raw.accounts.map(a => {
    const key = address(a.key);
    if (seen.has(key)) throw Error(`Duplicate account ${key}`);
    seen.add(key);
    if (a.absent === true) return {key, absent: true};
    if (!u64(a.lamports)) throw Error('Account lamports must be a UInt64 string');
    return {key, owner: address(a.owner), lamports: a.lamports, data: hex(a.data, 4_000_000, 'Account data')};
  });
  const keys = new Set(instruction.accounts.map(m => m.key));
  for (const a of accounts) if (!keys.has(a.key)) throw Error(`Snapshot account ${a.key} is not in the instruction`);
  const signers = [...new Set(instruction.accounts.filter(m => m.signer).map(m => m.key))];
  if (!Array.isArray(raw.programs) || raw.programs.length > 8) throw Error('Include at most 8 program binaries');
  const programs = raw.programs.map(p => ({id: address(p.id), binary: elf(p.binary)}));
  const slot = Number(raw.slot || 123456);
  if (!Number.isSafeInteger(slot) || slot < 0) throw Error('Invalid slot');
  return {schema: raw.schema, label, source: raw.source || null, slot, instruction, accounts, signers, programs};
}

function replaceAll(buffer, before, after) {
  let out = buffer, at = out.indexOf(before);
  while (at >= 0) { if (out === buffer) out = Buffer.from(buffer); after.copy(out, at); at = out.indexOf(before, at + 32); }
  return out;
}

export async function prepareFixture(raw, dir) {
  const f = validateFixture(raw);
  await mkdir(path.join(dir, 'programs'), {recursive: true});
  const digest = createHash('sha256').update(JSON.stringify(raw)).digest('hex');
  const substitutes = new Map(f.signers.map(key => {
    const seed = createHash('sha256').update(`Lean Lab replay ${digest} ${key}`).digest();
    const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
    const publicKey = Buffer.from(createPublicKey(createPrivateKey({key: der, format: 'der', type: 'pkcs8'})).export({format: 'jwk'}).x, 'base64url');
    return [key, {seed, key: encode58(publicKey)}];
  }));
  const renamed = key => substitutes.get(key)?.key || key;
  const swapped = data => { let b = Buffer.from(data, 'hex'); for (const [key, standin] of substitutes) b = replaceAll(b, decode58(key), decode58(standin.key)); return b.toString('hex') || '-'; };
  const lines = [`D ${f.label}`, `I ${f.instruction.programId} ${f.instruction.data || '-'}`];
  for (const m of f.instruction.accounts) lines.push(`M ${renamed(m.key)} ${m.signer ? 1 : 0} ${m.writable ? 1 : 0}`);
  for (const key of f.signers) lines.push(`S ${substitutes.get(key).seed.toString('hex')}`);
  for (const a of f.accounts) lines.push(a.absent ? `X ${renamed(a.key)}` : `A ${renamed(a.key)} ${renamed(a.owner)} ${a.lamports} ${swapped(a.data)}`);
  for (const p of f.programs) { const file = `${p.id}.so`; await writeFile(path.join(dir, 'programs', file), p.binary); lines.push(`P ${p.id} programs/${file}`); }
  lines.push('E');
  await writeFile(path.join(dir, 'cases.txt'), lines.join('\n') + '\n');
  await writeFile(path.join(dir, 'fixture.json'), JSON.stringify(raw, null, 2));
  return {hash: digest, label: f.label, signersReplaced: f.signers.length, programs: f.programs.length};
}
