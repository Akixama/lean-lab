import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {b58encode} from '../escrow/solana.mjs';
import {GAME_SIZE,gameState,initializeGame,matchingReceipts,previewInput,settleGame} from '../live-lane/sdk.mjs';
const key=n=>createHash('sha256').update(String(n)).digest();
const [program,game,x,o,a,b,c]=Array.from({length:7},(_,i)=>key(i));
const base={game:b58encode(game),program:b58encode(program),sequence:'0',cell:4,board:Array(9).fill(0),binaryHash:'a'.repeat(64)};
const make=(engine,data)=>({engine,build:(engine==='leansol'?'b':'c').repeat(64),outcome:'success',error:null,
  accounts:[{name:'live-lane-board',exists:true,lamports:'10000000',owner:b58encode(program),data}]});
const pair=[make('leansol','000000000100000000'),make('litesvm','000000000100000000')];
test('agreed receipt binds build, exact input and next state, and settlement requires outer signer metas',()=>{
  const proof=matchingReceipts({...base,reports:pair});
  assert.equal(proof.status,'agreed');
  assert.deepEqual(proof.board,[0,0,0,0,1,0,0,0,0]);
  const ix=settleGame({program,game,player:x,operators:[a,b],receipt:proof});
  assert.equal(ix.data.length,51);
  assert.ok(ix.data.subarray(19).equals(Buffer.from(proof.digest,'hex')));
  assert.deepEqual(ix.keys.map(k=>[k.isSigner,k.isWritable]),[[false,true],[true,false],[true,false],[true,false]]);
  assert.notEqual(matchingReceipts({...base,sequence:'1',reports:pair}).digest,proof.digest);
  assert.throws(()=>settleGame({program,game:key('other'),player:x,operators:[a,b],receipt:proof}));
});
test('mismatch, missing state, failed result and ownership changes do not yield a settlement',()=>{
  for(const reports of [[pair[0],make('litesvm','010000000000000000')], [pair[0],{...pair[1],accounts:[]}],
    [pair[0],{...pair[1],outcome:'rejected'}],[pair[0],{...pair[1],accounts:[{...pair[1].accounts[0],owner:b58encode(a)}]}]]){
    const proof=matchingReceipts({...base,reports});
    assert.equal(proof.status,'not-settled');
    assert.throws(()=>settleGame({program,game,player:x,operators:[a,b],receipt:proof}));
  }
  assert.throws(()=>matchingReceipts({...base,reports:[pair[0],pair[0]]}));
});
test('game decoding and thresholds reject malformed policy and duplicate signers',()=>{
  const opts={program,game,players:[x,o],operators:[a,b,c],threshold:2};
  const ix=initializeGame(opts);
  assert.deepEqual([...ix.data],[0,2,3,0]);
  assert.throws(()=>initializeGame({...opts,operators:[a,a]}));
  assert.throws(()=>initializeGame({...opts,threshold:1}));
  assert.throws(()=>previewInput(base.board,-1));
  const bytes=Buffer.alloc(GAME_SIZE);
  assert.throws(()=>gameState(bytes));
  bytes.write('LLANE001');bytes[8]=2;bytes[9]=3;
  [x,o,a,b,c].forEach((pk,i)=>pk.copy(bytes,10+i*32));
  bytes.writeBigUInt64LE(3n,170);
  assert.equal(gameState(bytes).sequence,'3');
  assert.deepEqual(gameState(bytes).operators,[a,b,c].map(b58encode));
});
