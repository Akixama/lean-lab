// Lean Escrow instructions, shared by the devnet test (Node) and the site (browser). No dependencies:
// callers pass in Buffer-like byte arrays and a sha256 function.
export const ESCROW_SIZE = 88;
export const SYSTEM_ID = new Uint8Array(32);

const le64 = n => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return b; };
const le32 = n => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const concat = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
const text = s => new TextEncoder().encode(s);

/** The escrow's address: System `create_with_seed(payer, seed, program)`. */
export async function escrowAddress(sha256, payer, seed, programId) {
  return sha256(concat(payer, text(seed), programId));
}

/** CreateAccountWithSeed (payer is the base and the funder) followed by Open. */
export function openInstructions({payer, payee, escrow, seed, programId, lamports, amount, deadline}) {
  return [
    {programId: SYSTEM_ID, keys: [{pubkey: payer, isSigner: true, isWritable: true}, {pubkey: escrow, isSigner: false, isWritable: true}, {pubkey: payer, isSigner: true, isWritable: false}],
     data: concat(le32(3), payer, le64(seed.length), text(seed), le64(lamports), le64(ESCROW_SIZE), programId)},
    {programId, keys: [{pubkey: payer, isSigner: true, isWritable: true}, {pubkey: escrow, isSigner: false, isWritable: true}, {pubkey: payee, isSigner: false, isWritable: false}],
     data: concat(new Uint8Array([0]), le64(amount), le64(deadline))},
  ];
}

export const releaseInstruction = ({payer, escrow, payee, programId}) => ({programId,
  keys: [{pubkey: payer, isSigner: true, isWritable: true}, {pubkey: escrow, isSigner: false, isWritable: true}, {pubkey: payee, isSigner: false, isWritable: true}], data: new Uint8Array([1])});
export const refundInstruction = ({payee, escrow, payer, programId}) => ({programId,
  keys: [{pubkey: payee, isSigner: true, isWritable: true}, {pubkey: escrow, isSigner: false, isWritable: true}, {pubkey: payer, isSigner: false, isWritable: true}], data: new Uint8Array([2])});
export const reclaimInstruction = ({payer, escrow, programId}) => ({programId,
  keys: [{pubkey: payer, isSigner: true, isWritable: true}, {pubkey: escrow, isSigner: false, isWritable: true}], data: new Uint8Array([3])});

/** Decode an escrow account's data. */
export function decodeEscrow(data) {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {payer: data.slice(0, 32), payee: data.slice(32, 64), amount: v.getBigUint64(64, true), deadline: v.getBigUint64(72, true), open: data[80] === 1};
}
