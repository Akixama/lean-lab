import { createHash } from 'node:crypto';
import { b58decode, b58encode, u64 } from '../escrow/solana.mjs';

export const GAME_SIZE = 220;
export const RULES = 'lean-lab/live-lane/tic-tac-toe/v1';
const fixed = (value, size, label) => {
  if (!(value instanceof Uint8Array) || value.length !== size) throw Error('Invalid '+label);
  return Buffer.from(value);
};
export function publicKey(address) {
  if (typeof address !== 'string' || address.length < 32 || address.length > 44) throw Error('Invalid public key');
  const key = fixed(b58decode(address), 32, 'public key');
  if (b58encode(key) !== address) throw Error('Noncanonical public key');
  return key;
}
const meta = (pubkey, isSigner=false, isWritable=false) => ({pubkey:fixed(pubkey,32,'public key'),isSigner,isWritable});
const digest = bytes => createHash('sha256').update(bytes).digest();
export function gameState(data) {
  const b=fixed(data,GAME_SIZE,'game state');
  if (b.subarray(0,8).toString() !== 'LLANE001' || b[9]<2 || b[9]>3 || b[8]<2 || b[8]>b[9])
    throw Error('Not a Live Lane game');
  return {threshold:b[8],players:[10,42].map(i=>b58encode(b.subarray(i,i+32))),
    operators:Array.from({length:b[9]},(_,i)=>b58encode(b.subarray(74+i*32,106+i*32))),
    sequence:b.readBigUInt64LE(170).toString(),board:[...b.subarray(178,187)],lastMask:b[187],
    lastReceipt:b.subarray(188,220).toString('hex')};
}
export function initializeGame({program, game, players, operators, threshold=operators.length}) {
  if (!Array.isArray(players) || players.length!==2 || ![2,3].includes(operators.length) ||
      !Number.isInteger(threshold) || threshold<2 || threshold>operators.length) throw Error('Invalid game policy');
  const identities=[game,...players,...operators].map(k=>fixed(k,32,'identity'));
  if (new Set(identities.map(b58encode)).size!==identities.length) throw Error('Players and operators must be distinct');
  return {programId:fixed(program,32,'program ID'),keys:[meta(game,true,true),...players.map(k=>meta(k)),...operators.map(k=>meta(k))],
    data:Buffer.from([0,threshold,operators.length,0])};
}
export function previewInput(board,cell) {
  if (!Number.isInteger(cell) || cell<0 || cell>8 || !Array.isArray(board) || board.length!==9 ||
      board.some(x=>![0,1,2].includes(x))) throw Error('Invalid board or cell');
  return {instruction:Buffer.from([2,cell]).toString('hex'), accounts:['live-lane-board:program:10000000:'+Buffer.from(board).toString('hex')+':w']};
}
export function matchingReceipts({program,game,sequence,cell,board,binaryHash,reports}) {
  previewInput(board,cell); publicKey(program); publicKey(game);
  if (!/^(0|[1-9]\d{0,19})$/.test(sequence) || !/^[a-f0-9]{64}$/.test(binaryHash)) throw Error('Invalid receipt context');
  u64(sequence);
  if (reports.length!==2 || reports[0].engine!=='leansol' || reports[1].engine!=='litesvm') throw Error('Both independent engines must report');
  const clean=reports.map(r=>{
    if (!/^[a-f0-9]{64}$/.test(r.build)) throw Error('Invalid engine build fingerprint');
    const a=r.accounts?.find(a=>a.name==='live-lane-board');
    const valid = r.outcome==='success' && a?.exists && /^0[012](?:0[012]){8}$/.test(a.data) &&
      a.lamports==='10000000' && typeof a.owner==='string';
    return {engine:r.engine,build:r.build,outcome:r.outcome,error:r.error?.slice(0,240)??null,
      data:valid?a.data:null,owner:valid?a.owner:null};
  });
  const receipt={rules:RULES,program,game,sequence,cell,input:Buffer.from(board).toString('hex'),binaryHash,engines:clean};
  if (clean.some(r=>!r.data) || clean[0].data!==clean[1].data || clean[0].owner!==clean[1].owner)
    return {status:'not-settled',reason:'Engines disagreed or did not both succeed',...receipt};
  return {status:'agreed',...receipt,board:[...Buffer.from(clean[0].data,'hex')],
    digest:digest(Buffer.from(JSON.stringify(receipt))).toString('hex')};
}
export function settleGame({program,game,player,operators,receipt}) {
  if (receipt.status!=='agreed' || receipt.program!==b58encode(program) || receipt.game!==b58encode(game) ||
      !/^[a-f0-9]{64}$/.test(receipt.digest)) throw Error('No matching receipt for this game');
  previewInput(receipt.board,receipt.cell);
  if (!Array.isArray(operators) || ![2,3].includes(operators.length)) throw Error('Invalid settlement operators');
  return {programId:fixed(program,32,'program ID'),keys:[meta(game,false,true),meta(player,true),...operators.map(k=>meta(k,true))],
    data:Buffer.concat([Buffer.from([1]),u64(receipt.sequence),Buffer.from([receipt.cell]),Buffer.from(receipt.board),Buffer.from(receipt.digest,'hex')])};
}
