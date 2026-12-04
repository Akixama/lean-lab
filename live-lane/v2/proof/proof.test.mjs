import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {groth16} from 'snarkjs';
import {commitBid,newSalt,proveAuction} from './prover.mjs';

const P=21888242871839275222246405745257275088696311157297823662689037894645226208583n;
const fromBe=(bytes)=>BigInt('0x'+Buffer.from(bytes).toString('hex'));
const vk=JSON.parse(await readFile(new URL('./verification_key.json',import.meta.url)));
after(async()=>{await globalThis.curve_bn128?.terminate();});
function snarkProof(bytes) {
  const n=Array.from({length:8},(_,i)=>fromBe(bytes.subarray(i*32,i*32+32)));
  return {protocol:'groth16',curve:'bn128',pi_a:[String(n[0]),String((P-n[1])%P),'1'],
    pi_b:[[String(n[3]),String(n[2])],[String(n[5]),String(n[4])],['1','0']],
    pi_c:[String(n[6]),String(n[7]),'1']};
}
async function verify({proof,commitA,commitB,winner}) {
  return groth16.verify(vk,[String(winner),String(fromBe(commitA)),String(fromBe(commitB))],snarkProof(proof));
}

test('fixtures and freshly randomized proofs verify, forged winners and changed commitments do not',async()=>{
  const fixture=await readFile(new URL('./fixture.bin',import.meta.url));
  const existing={commitA:fixture.subarray(0,32),commitB:fixture.subarray(32,64),winner:fixture[64],proof:fixture.subarray(65)};
  assert.equal(await verify(existing),true);
  assert.equal(await verify({...existing,winner:3-existing.winner}),false);
  assert.equal(await verify({...existing,commitA:existing.commitB}),false);

  const saltA=newSalt(),saltB=newSalt();
  const result=await proveAuction({bidA:0xffffffff,bidB:0xffffffff,saltA,saltB});
  assert.equal(result.winner,1);
  assert.equal(result.proof.length,256);
  assert.deepEqual(result.commitA,await commitBid('4294967295',saltA));
  assert.notDeepEqual(result.commitA,result.commitB);
  assert.equal(await verify(result),true);
  assert.deepEqual(Object.keys(result).sort(),['commitA','commitB','proof','winner']);
});
test('invalid uint32 bids and malformed salts are rejected',async()=>{
  await assert.rejects(commitBid('4294967296',newSalt()),/32-bit/);
  await assert.rejects(commitBid(-1,newSalt()),/32-bit/);
  await assert.rejects(commitBid('2','0'.repeat(62)),/Salt/);
});
