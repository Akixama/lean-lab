import {createHash,randomBytes} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {b58encode,createAccount,keypair,transaction,u64} from '../../escrow/solana.mjs';
import {laneRpc,loadKey} from '../service.mjs';
import {publicKey} from '../sdk.mjs';
import {APP_SIZE,decodeApp,initAppInstruction,settleAppInstruction,proveAppInstruction} from './sdk.mjs';
import {runAppEngines} from './engines.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest();
const PROOF_SCHEME=digest('Lean Lab / sealed bid winner / Groth16 v1');
const U64=(1n<<64n)-1n;
const U32=(1n<<32n)-1n;
const SESSION_MS=30*60_000;
function decimal(raw,max) {
  if (typeof raw!=='string'||!/^(0|[1-9][0-9]{0,19})$/.test(raw)||BigInt(raw)>max) throw Error('Invalid unsigned integer');
  return BigInt(raw);
}
export async function openV2(config) {
  const program=publicKey(config.program), {net,cluster}=await laneRpc(config);
  const payer=await loadKey(config.payer);
  const operators=await Promise.all(config.operators.map(loadKey));
  if (operators.length!==2 || new Set([payer,...operators].map(k=>k.address)).size!==3) throw Error('Demo requires two distinct operators and a separate payer');
  if (!(await net.account(config.program))?.executable) throw Error('V2 program has not been deployed to this cluster');
  const dir=resolve(config.dataDir);
  await mkdir(dir,{recursive:true,mode:0o700});
  const counterPath=resolve(dir,'counter-'+config.program+'.json');
  const counterDigest=digest(await readFile(config.counterBinary));
  const counterHash=counterDigest.toString('hex');
  let counterAccount=null,activeAuction=null,expiryTimer=null,busy=false;
  const loadCounterKey=async ()=>{
    if(counterAccount)return counterAccount;
    try {counterAccount=await loadKey(counterPath);} catch(e){if(e.code!=='ENOENT')throw e;}
    return counterAccount;
  };
  async function readApp(address){
    const a=await net.account(address);
    if(!a)return null;
    if(a.owner!==config.program||a.executable)throw Error('Account is not owned by the configured V2 program');
    return decodeApp(Buffer.from(a.data[0],'base64'));
  }
  function counter(state){
    if(!state)return null;
    if(state.rule!==0||state.binaryHash!==counterHash||state.state.length!==8)throw Error('Unexpected counter app policy or state');
    return {value:state.state.readBigUInt64LE().toString(),sequence:state.sequence};
  }
  async function serial(fn){
    if(busy)throw Error('Another V2 action is still running');
    busy=true;try{return await fn();}finally{busy=false;}
  }
  const send=async(ix,signers)=>net.send(transaction(ix,signers,await net.blockhash()));
  async function createApp(app,state,rule,hash,participants=[]) {
    const ix=initAppInstruction({program,app:app.publicKey,authority:payer.publicKey,operators:operators.map(k=>k.publicKey),threshold:2,
      rule,binaryHash:hash,state,participants:participants.map(k=>k.publicKey)});
    return send([createAccount(payer.publicKey,app.publicKey,await net.rentExempt(APP_SIZE),APP_SIZE,program),ix],[payer,app,...participants]);
  }
  function clearAuction(){
    activeAuction=null;
    clearTimeout(expiryTimer);expiryTimer=null;
  }
  function expireAuction(){
    if(activeAuction && activeAuction.expires<=Date.now())clearAuction();
  }
  return {
    async status(){
      expireAuction();
      const app=await loadCounterKey();
      return {enabled:true,cluster,program:config.program,app:app?.address??null,counter:app?counter(await readApp(app.address)):null};
    },
    async createCounter(){return serial(async ()=>{
      let app=await loadCounterKey();
      if(!app){
        app=keypair(randomBytes(32));
        await writeFile(counterPath,JSON.stringify([...app.seed,...app.publicKey]),{flag:'wx',mode:0o600});
        counterAccount=app;
      }
      const old=await readApp(app.address);
      if(old)return {status:'existing',cluster,app:app.address,counter:counter(old)};
      const signature=await createApp(app,Buffer.alloc(8),0,counterDigest);
      return {status:'created',cluster,app:app.address,signature,counter:counter(await readApp(app.address))};
    });},
    async add(amount,sequence){return serial(async ()=>{
      const n=decimal(amount,U64);decimal(sequence,U64);
      if(n===0n)throw Error('Add an amount greater than zero');
      const app=await loadCounterKey();if(!app)throw Error('Create a counter app first');
      const before=await readApp(app.address);if(!before)throw Error('Counter creation has not been confirmed');
      if(before.sequence!==sequence)return {status:'not-settled',cluster,app:app.address,counter:counter(before),reason:'The counter changed. Refresh before trying again.'};
      const result=await runAppEngines({binary:config.counterBinary,leansol:config.leansol,agave:config.agave,
        expectedBinaryHash:counterHash,app:app.address,sequence,state:before.state,action:u64(n)});
      if(result.status!=='agreed')return {...result,cluster,app:app.address,counter:counter(before)};
      const ix=settleAppInstruction({program,app:app.publicKey,authority:payer.publicKey,operators:operators.map(k=>k.publicKey),
        sequence,nextState:result.nextState,receiptHash:result.receiptHash});
      const signature=await send([ix],[payer,...operators]);
      return {status:'settled',cluster,signature,app:app.address,counter:counter(await readApp(app.address)),receipt:result.receipt};
    });},
    async seal(bidA,bidB){return serial(async ()=>{
      const a=decimal(bidA,U32),b=decimal(bidB,U32);
      expireAuction();
      if(activeAuction)throw Error('Settle the existing sealed auction first');
      const {commitBid,newSalt}=await import('./proof/prover.mjs');
      const app=keypair(randomBytes(32));
      const participants=[keypair(randomBytes(32)),keypair(randomBytes(32))];
      const saltA=newSalt(),saltB=newSalt();
      const [commitA,commitB]=await Promise.all([commitBid(a.toString(),saltA),commitBid(b.toString(),saltB)]);
      const first=Buffer.concat([commitA,commitB,Buffer.from([0])]);
      const signature=await createApp(app,first,1,PROOF_SCHEME,participants);
      activeAuction={address:app.address,bidA:a.toString(),bidB:b.toString(),saltA,saltB,expires:Date.now()+SESSION_MS};
      expiryTimer=setTimeout(clearAuction,SESSION_MS);expiryTimer.unref();
      return {status:'sealed',cluster,auction:app.address,signature,commitA:commitA.toString('hex'),commitB:commitB.toString('hex')};
    });},
    async prove(auction){return serial(async ()=>{
      const address=publicKey(auction);
      const old=await readApp(auction);
      if(!old||old.rule!==1||old.state.length!==65)throw Error('This is not a sealed auction');
      const [commitA,commitB]=[old.state.subarray(0,32),old.state.subarray(32,64)];
      if(old.state[64]!==0){
        if(activeAuction?.address===auction)clearAuction();
        return {status:'proved',cluster,auction,winner:old.state[64],commitA:commitA.toString('hex'),commitB:commitB.toString('hex')};
      }
      expireAuction();
      if(activeAuction?.address!==auction)throw Error('This local demo no longer has the private bids for that auction');
      const {proveAuction}=await import('./proof/prover.mjs');
      let proof;
      try {proof=await proveAuction(activeAuction);} catch {throw Error('Private proof generation failed');}
      if(!Buffer.from(proof.commitA).equals(commitA)||!Buffer.from(proof.commitB).equals(commitB))throw Error('Proof commitment does not match the on-chain auction');
      const ix=proveAppInstruction({program,app:address,sequence:old.sequence,winner:proof.winner,proof:proof.proof});
      const signature=await send([ix],[payer]);
      const after=await readApp(auction);
      if(after?.state[64]!==proof.winner)throw Error('Proof confirmation did not match the stored winner');
      clearAuction();
      return {status:'proved',cluster,auction,signature,winner:after.state[64],commitA:commitA.toString('hex'),commitB:commitB.toString('hex')};
    });},
  };
}
