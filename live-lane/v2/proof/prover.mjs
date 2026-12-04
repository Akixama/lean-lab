import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildPoseidon} from 'circomlibjs';
import {groth16} from 'snarkjs';

const DOMAIN=BigInt('0x'+Buffer.from('LEAN_LAB_AUCTION_V1').toString('hex'));
const P=21888242871839275222246405745257275088696311157297823662689037894645226208583n;
const be=(x)=>Buffer.from(BigInt(x).toString(16).padStart(64,'0'),'hex');
const value=(arg)=>{
  if(typeof arg!=='string'&&typeof arg!=='number'&&typeof arg!=='bigint') throw Error('Bid must be an unsigned 32-bit integer');
  if(!/^(0|[1-9][0-9]{0,9})$/.test(String(arg))) throw Error('Bid must be an unsigned 32-bit integer');
  const n=BigInt(arg);
  if(n>0xffffffffn) throw Error('Bid must be an unsigned 32-bit integer');
  return n;
};
const secret=(arg)=>{
  if(typeof arg!=='string'||!/^[a-f0-9]{62}$/.test(arg)||/^0+$/.test(arg)) throw Error('Salt must be a nonzero 31-byte lowercase hex string');
  return BigInt('0x'+arg);
};
let poseidon;
const wasm=fileURLToPath(new URL('./build/auction_js/auction.wasm',import.meta.url));
const zkey=fileURLToPath(new URL('./auction-devnet.zkey',import.meta.url));

export const newSalt=()=>{let salt;do{salt=randomBytes(31).toString('hex');}while(/^0+$/.test(salt));return salt;};
export async function commitBid(bid,salt) {
  const b=value(bid),s=secret(salt);
  const hash=await (poseidon??=buildPoseidon());
  return be(hash.F.toObject(hash([DOMAIN,b,s])));
}
export async function proveAuction({bidA,saltA,bidB,saltB}) {
  const a=value(bidA),b=value(bidB),sa=secret(saltA),sb=secret(saltB);
  const [commitA,commitB]=await Promise.all([commitBid(a,saltA),commitBid(b,saltB)]);
  const input={commitA:BigInt('0x'+commitA.toString('hex')).toString(),commitB:BigInt('0x'+commitB.toString('hex')).toString(),
    bidA:a.toString(),bidB:b.toString(),saltA:sa.toString(),saltB:sb.toString()};
  let out;
  try { out=await groth16.fullProve(input,wasm,zkey,undefined,undefined,{singleThread:true}); }
  catch { throw Error('Auction proof generation failed; check the proof setup and supplied inputs.'); }
  const {proof:p,publicSignals}=out;
  const winner=a<b?2:1;
  if(publicSignals.length!==3||publicSignals[0]!==String(winner)||publicSignals[1]!==input.commitA||publicSignals[2]!==input.commitB)
    throw Error('Unexpected public signals from the auction proof');
  const proof=Buffer.concat([
    be(p.pi_a[0]),be((P-BigInt(p.pi_a[1]))%P),
    be(p.pi_b[0][1]),be(p.pi_b[0][0]),be(p.pi_b[1][1]),be(p.pi_b[1][0]),
    be(p.pi_c[0]),be(p.pi_c[1])
  ]);
  if(proof.length!==256)throw Error('Unexpected auction proof encoding');
  return {commitA,commitB,winner,proof};
}
