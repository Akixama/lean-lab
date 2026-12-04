import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {b58encode} from '../escrow/solana.mjs';
import {APP_SIZE,decodeApp,initAppInstruction,settleAppInstruction,proveAppInstruction,sequenceValue} from '../live-lane/v2/sdk.mjs';
import {runAppEngines} from '../live-lane/v2/engines.mjs';
import {decodeCounter,encodeCounter} from '../live-lane/v2/examples/counter.mjs';

const key=n=>createHash('sha256').update(String(n)).digest();
const [program,app,authority,a,b,c,alice,bob]=Array.from({length:8},(_,i)=>key(i));
const binaryHash=key('example binary');
const initial=encodeCounter('773');
const init={program,app,authority,operators:[a,b,c],threshold:2,rule:0,binaryHash,state:initial};
const stateArray=(value,state=initial)=>{
  const buf=Buffer.alloc(APP_SIZE);
  buf.write('LLAPP002');
  buf.set([0,2,3,state.length],8);
  buf.writeBigUInt64LE(BigInt(value),12);
  buf.set(binaryHash,20);
  buf.set(authority,52);
  [a,b,c].forEach((k,i)=>buf.set(k,84+i*32));
  buf.set(state,180);
  return buf;
};

test('quorum SDK encodes exact account metas, lengths, sequence and digest',()=>{
  const first=initAppInstruction(init);
  assert.equal(first.data.length,45);
  assert.deepEqual([...first.data.subarray(0,5)],[16,0,2,3,8]);
  assert.deepEqual(first.data.subarray(5,37),binaryHash);
  assert.deepEqual(first.data.subarray(37),initial);
  assert.deepEqual(first.keys.map(k=>[k.isSigner,k.isWritable]),[[true,true],[true,false],[false,false],[false,false],[false,false]]);
  const next=encodeCounter(777),receipt=key('receipt');
  const move=settleAppInstruction({program,app,authority,operators:[a,c],sequence:'23',nextState:next,receiptHash:receipt});
  assert.equal(move.data[0],17);
  assert.equal(move.data.readBigUInt64LE(1),23n);
  assert.deepEqual(move.data.subarray(9,17),next);
  assert.deepEqual(move.data.subarray(17),receipt);
  assert.deepEqual(move.keys.map(k=>[k.isSigner,k.isWritable]),[[false,true],[true,false],[true,false],[true,false]]);
  assert.equal(decodeCounter(next),777n);
});
test('decode preserves the opaque app state, signer policy and u64 sequence',()=>{
  const raw=stateArray(18446744073709551615n),state=decodeApp(raw);
  assert.deepEqual(state,{rule:0,threshold:2,operatorCount:3,stateLength:8,authority:b58encode(authority),
    operators:[a,b,c].map(b58encode),binaryHash:binaryHash.toString('hex'),sequence:'18446744073709551615',state:initial,receiptHash:'0'.repeat(64)});
  assert.throws(()=>decodeApp(raw.subarray(0,APP_SIZE-1)));
  raw[APP_SIZE-1]=1;
  assert.throws(()=>decodeApp(raw));
});
test('rejects duplicate signer identities, wrong bounds, or all-zero hashes',()=>{
  for (const args of [{operators:[a,a]},{operators:[a,authority]},{threshold:1},{state:Buffer.alloc(97)},{binaryHash:Buffer.alloc(32)}]) {
    assert.throws(()=>initAppInstruction({...init,...args}));
  }
  for (const value of [-1,Number.MAX_SAFE_INTEGER+1,'18446744073709551616','0001','1\n']) assert.throws(()=>sequenceValue(value));
  assert.throws(()=>settleAppInstruction({program,app,authority,operators:[a,b],sequence:0n,nextState:initial,receiptHash:Buffer.alloc(32)}));
});
test('sealed auction initialization needs both bidder signatures; closure needs only the fee payer externally',()=>{
  const state=Buffer.alloc(65);
  state[31]=1;
  state[63]=2;
  const ix=initAppInstruction({...init,rule:1,state,participants:[alice,bob]});
  assert.deepEqual(ix.data.subarray(37),state);
  assert.deepEqual(ix.keys.slice(-2).map(k=>[k.pubkey,k.isSigner]),[[alice,true],[bob,true]]);
  assert.throws(()=>initAppInstruction({...init,rule:1,state,participants:[alice,authority]}));
  assert.throws(()=>initAppInstruction({...init,rule:1,state,participants:[alice,alice]}));
  const close=proveAppInstruction({program,app,sequence:'0',winner:1,proof:Buffer.alloc(256,3)});
  assert.deepEqual([...close.data.subarray(0,10)],[18,0,0,0,0,0,0,0,0,1]);
  assert.deepEqual(close.keys.map(k=>[k.isSigner,k.isWritable]),[[false,true]]);
  assert.throws(()=>proveAppInstruction({program,app,sequence:0n,winner:1,proof:Buffer.alloc(255)}));
});
const elf=process.env.LIVE_LANE_V2_COUNTER_ELF,leansol=process.env.LEANSOL_BIN,agave=process.env.LEAN_LAB_AGAVE_RUNNER;
test('both real runtimes produce the same counter state; overflow or wrong ELF fails closed',{skip:!(elf&&leansol&&agave)},async()=>{
  const hash=createHash('sha256').update(await readFile(elf)).digest();
  const args={binary:elf,leansol,agave,expectedBinaryHash:hash,app,sequence:'1',state:encodeCounter(13),action:encodeCounter(7)};
  const receipt=await runAppEngines(args);
  assert.equal(receipt.status,'agreed',JSON.stringify(receipt));
  assert.equal(decodeCounter(receipt.nextState),20n);
  assert.deepEqual(receipt.receipt.engines.map(engine=>engine.status),['success','success']);
  assert.match(receipt.receiptHash,/^[a-f0-9]{64}$/);
  assert.notEqual(receipt.receiptHash,(await runAppEngines({...args,sequence:'2'})).receiptHash);
  assert.equal((await runAppEngines({...args,state:encodeCounter(18446744073709551615n)})).status,'not-settled');
  await assert.rejects(()=>runAppEngines({...args,expectedBinaryHash:Buffer.alloc(32)}),/does not match/);
});
