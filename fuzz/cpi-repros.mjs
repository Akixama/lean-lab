// Two small programs that each make one SPL Token CPI (lean-svm Examples/HuntSetAuth.lean and
// Examples/HuntCpiFail.lean), with cases that only vary amounts and balances.
import {keyBytes} from './abi.mjs';
import {TOKEN} from './boundlaunch.mjs';

const u64 = v => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt.asUintN(64, BigInt(v))); return b; };
const hex = b => Buffer.from(b).toString('hex');
const RENT_MINT = '1461600', RENT_TOKEN = '2039280';
export function mintData(authority, supply, decimals = 6) {
  const d = Buffer.alloc(82);
  if (authority) { d.writeUInt32LE(1, 0); keyBytes(authority).copy(d, 4); }
  u64(supply).copy(d, 36); d[44] = decimals; d[45] = 1;
  return hex(d);
}
export function tokenData(mint, owner, amount) {
  const d = Buffer.alloc(165);
  keyBytes(mint).copy(d, 0); keyBytes(owner).copy(d, 32); u64(amount).copy(d, 64); d[108] = 1;
  return hex(d);
}
const tokenProgram = {name: TOKEN, owner: 'BPFLoaderUpgradeab1e11111111111111111111111', lamports: '1', data: '', signer: false, writable: false};

export const HuntSetAuth = r => ({instruction: '', accounts: [
  {name: 'mint', owner: TOKEN, lamports: RENT_MINT, data: mintData('authority', r.int(1_000_000)), signer: false, writable: true},
  {name: 'authority', owner: 'system', lamports: '1000000000', data: '', signer: true, writable: false},
  tokenProgram]});

export const HuntCpiFail = r => {
  const balance = BigInt(r.int(1000));
  const amount = r.chance(0.5) ? balance + BigInt(1 + r.int(10)) : BigInt(r.int(Number(balance) + 1));
  return {instruction: hex(u64(amount)), accounts: [
    {name: 'src', owner: TOKEN, lamports: RENT_TOKEN, data: tokenData('mint', 'owner', balance), signer: false, writable: true},
    {name: 'dst', owner: TOKEN, lamports: RENT_TOKEN, data: tokenData('mint', 'other', 0), signer: false, writable: true},
    {name: 'owner', owner: 'system', lamports: '1000000000', data: '', signer: true, writable: false},
    {name: 'out', owner: 'program', lamports: '1000000', data: '00'.repeat(8), signer: false, writable: true},
    tokenProgram]};
};
