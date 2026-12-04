// External applications opt in by registering exact transition bytes and a signer policy.
import {b58encode, u64} from '../../escrow/solana.mjs';
import {publicKey} from '../sdk.mjs';

export const APP_SIZE=336;
export const MAX_APP_STATE=96;
export const APP_QUORUM=0;
export const APP_AUCTION_PROOF=1;
const MAGIC=Buffer.from('LLAPP002');
const MAX_U64=(1n<<64n)-1n;
const FIELD_MODULUS=21888242871839275222246405745257275088548364400416034343698204186575808495617n;

export function bytes(value,min,max,label) {
  if (typeof value==='string') {
    if (value.length<min*2||value.length>max*2||!/^(?:[0-9a-f]{2})*$/.test(value)) throw Error('Invalid '+label);
    value=Buffer.from(value,'hex');
  }
  if (!(value instanceof Uint8Array)||value.length<min||value.length>max) throw Error('Invalid '+label);
  return Buffer.from(value);
}
export function sequenceValue(value) {
  if (typeof value==='string'&&!/^(0|[1-9]\d{0,19})$/.test(value)) throw Error('Invalid sequence');
  if (typeof value==='number'&&(!Number.isSafeInteger(value)||value<0)) throw Error('Invalid sequence');
  if (!['string','bigint','number'].includes(typeof value)) throw Error('Invalid sequence');
  const n=BigInt(value);
  if (n<0n||n>MAX_U64) throw Error('Invalid sequence');
  return n;
}
export const keyBytes=value=>typeof value==='string'?publicKey(value):bytes(value,32,32,'public key');
export const appAddress=value=>b58encode(keyBytes(value));
const meta=(address,isSigner=false,isWritable=false)=>({pubkey:keyBytes(address),isSigner,isWritable});
const nonzero=data=>data.some(v=>v!==0);
const distinct=keys=>new Set(keys.map(appAddress)).size===keys.length;
const hashBytes=(v,label)=>bytes(v,32,32,label);
const checkRule=rule=>{if (![APP_QUORUM,APP_AUCTION_PROOF].includes(rule))throw Error('Invalid app rule');};
function checkPolicy(rule,threshold,count) {
  checkRule(rule);
  if (![2,3].includes(count)||!Number.isInteger(threshold)||threshold<2||threshold>count) throw Error('Invalid operator policy');
}
function canonicalCommitment(input) {
  return nonzero(input)&&BigInt('0x'+input.toString('hex'))<FIELD_MODULUS;
}
function validateAuction(state, initial=false) {
  if (state.length!==65||!canonicalCommitment(state.subarray(0,32))||!canonicalCommitment(state.subarray(32,64))||
      state.subarray(0,32).equals(state.subarray(32,64))||(initial?state[64]!==0:state[64]>2)) throw Error('Invalid auction state');
}

export function decodeApp(data) {
  const raw=bytes(data,APP_SIZE,APP_SIZE,'application account');
  if (!raw.subarray(0,8).equals(MAGIC)) throw Error('Not a Live Lane v2 application account');
  const [rule,threshold,count,stateLength]=[raw[8],raw[9],raw[10],raw[11]];
  checkPolicy(rule,threshold,count);
  if (stateLength<1||stateLength>MAX_APP_STATE||nonzero(raw.subarray(180+stateLength,276))||nonzero(raw.subarray(308,336))) throw Error('Invalid application state layout');
  const authority=b58encode(raw.subarray(52,84));
  const operators=Array.from({length:count},(_,i)=>b58encode(raw.subarray(84+32*i,116+32*i)));
  if (!distinct([authority,...operators])||nonzero(raw.subarray(84+32*count,180))) throw Error('Invalid operator identities');
  const state=raw.subarray(180,180+stateLength);
  if (rule===APP_AUCTION_PROOF) validateAuction(state);
  const binaryHash=raw.subarray(20,52);
  if (!nonzero(binaryHash)) throw Error('Missing registered binary hash');
  return {rule,threshold,operatorCount:count,authority,operators,stateLength,sequence:raw.readBigUInt64LE(12).toString(),
    binaryHash:binaryHash.toString('hex'),state,receiptHash:raw.subarray(276,308).toString('hex')};
}
export function initAppInstruction({program,app,authority,operators,threshold=operators?.length,rule=APP_QUORUM,binaryHash,state,participants=[]}) {
  if (!Array.isArray(operators)||!Array.isArray(participants)) throw Error('Invalid application identities');
  checkPolicy(rule,threshold,operators.length);
  if (!distinct([app,authority,...operators])) throw Error('Application, authority and operators must be distinct');
  const current=bytes(state,1,MAX_APP_STATE,'initial application state');
  const binary=hashBytes(binaryHash,'transition binary hash');
  if (!nonzero(binary)) throw Error('Missing registered binary hash');
  if (rule===APP_AUCTION_PROOF) {
    validateAuction(current,true);
    if (participants.length!==2||!distinct([app,authority,...operators,...participants])) throw Error('Auction requires two distinct participant signers');
  } else if (participants.length) throw Error('Quorum app cannot include participant accounts');
  return {programId:keyBytes(program),keys:[meta(app,true,true),meta(authority,true),...operators.map(k=>meta(k)),...participants.map(k=>meta(k,true))],
    data:Buffer.concat([Buffer.from([16,rule,threshold,operators.length,current.length]),binary,current])};
}
export function settleAppInstruction({program,app,authority,operators,sequence,nextState,receiptHash}) {
  if (!Array.isArray(operators)||![2,3].includes(operators.length)||!distinct([app,authority,...operators])) throw Error('Settlement requires two or three distinct operators');
  const output=bytes(nextState,1,MAX_APP_STATE,'next state');
  const receipt=hashBytes(receiptHash,'receipt hash');
  if (!nonzero(receipt)) throw Error('Missing receipt hash');
  return {programId:keyBytes(program),keys:[meta(app,false,true),meta(authority,true),...operators.map(k=>meta(k,true))],
    data:Buffer.concat([Buffer.from([17]),u64(sequenceValue(sequence)),output,receipt])};
}
export function proveAppInstruction({program,app,sequence,winner,proof}) {
  if (![1,2].includes(winner)) throw Error('Invalid auction winner');
  return {programId:keyBytes(program),keys:[meta(app,false,true)],
    data:Buffer.concat([Buffer.from([18]),u64(sequenceValue(sequence)),Buffer.from([winner]),bytes(proof,256,256,'Groth16 proof')])};
}
