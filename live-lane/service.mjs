import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {b58encode, keypair, rpc, transaction} from '../escrow/solana.mjs';
import {parseLean} from '../native-report.mjs';
import {gameState, publicKey, previewInput, matchingReceipts, settleGame, RULES} from './sdk.mjs';

export const DEVNET = 'https://api.devnet.solana.com';
export const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';

export async function loadKey(file) {
  const raw=JSON.parse(await readFile(file,'utf8'));
  if (!Array.isArray(raw) || raw.length!==64 || raw.some(x=>!Number.isInteger(x)||x<0||x>255))
    throw Error('Expected a 64-byte Solana keypair file');
  const kp=keypair(Buffer.from(raw.slice(0,32)));
  if (!kp.publicKey.equals(Buffer.from(raw.slice(32)))) throw Error('Keypair public key does not match seed');
  return kp;
}
const sha = async file => createHash('sha256').update(await readFile(file)).digest('hex');
function run(exe,args,input) {
  return new Promise((resolve,reject)=>{
    const child=spawn(exe,args,{stdio:['pipe','pipe','pipe'],windowsHide:true});
    const cap=524288;
    let out='',err='';
    const timer=setTimeout(()=>{child.kill();reject(Error('Engine timed out'));},20_000);
    child.on('error',e=>{clearTimeout(timer);reject(e);});
    child.stdout.on('data',d=>{out+=d;if(out.length>cap){child.kill();reject(Error('Engine output too large'));}});
    child.stderr.on('data',d=>{err+=d;if(err.length>cap){child.kill();reject(Error('Engine error output too large'));}});
    child.stdin.on('error',()=>{});
    child.on('close',code=>{clearTimeout(timer);if(code!==0)reject(Error('Engine exited unsuccessfully'));else resolve({stdout:out,stderr:err});});
    child.stdin.end(input);
  });
}

export async function laneRpc(cfg) {
  const cluster=cfg.cluster??'devnet';
  const address=cfg.rpc??(cluster==='localnet'?'http://127.0.0.1:8899':DEVNET);
  const url=new URL(address);
  if (url.username||url.password||!['http:','https:'].includes(url.protocol))
    throw Error('Invalid Live Lane RPC URL');
  if (cluster==='localnet' && !['127.0.0.1','localhost','[::1]'].includes(url.hostname))
    throw Error('Local validator RPC must be on loopback');
  if (!['devnet','localnet'].includes(cluster)) throw Error('Only devnet and localnet are supported');
  const net=rpc(address);
  const genesis=await net.call('getGenesisHash');
  if (cluster==='devnet' && genesis!==DEVNET_GENESIS) throw Error('Configured RPC is not Solana devnet');
  return {net,cluster};
}
export async function openLane(cfg) {
  const program=publicKey(cfg.program),game=publicKey(cfg.game);
  const {net,cluster}=await laneRpc(cfg);
  const [payer,players,operators]=await Promise.all([loadKey(cfg.payer),Promise.all(cfg.players.map(loadKey)),Promise.all(cfg.operators.map(loadKey))]);
  const [binaryHash,leanBuild,agaveBuild]=await Promise.all([sha(cfg.binary),sha(cfg.leansol),sha(cfg.agave)]);
  if (leanBuild===agaveBuild) throw Error('Independent engine binaries required');
  const readState=async ()=>{
    const value=await net.account(cfg.game);
    if (!value || value.owner!==cfg.program || value.executable) throw Error('Configured game is not owned by the settlement program');
    return gameState(Buffer.from(value.data[0],'base64'));
  };
  const configState=await readState();
  if (players.some((kp,i)=>kp.address!==configState.players[i]) || players.length!==2 ||
      operators.length<configState.threshold || operators.some(k=>!configState.operators.includes(k.address)) ||
      new Set(operators.map(k=>k.address)).size!==operators.length) throw Error('Keys do not match the game policy');

  let busy=false;
  return {
    async status(){return {enabled:true,cluster,program:cfg.program,game:cfg.game,rules:RULES,
      engines:[{name:'Lean Client',build:leanBuild},{name:'LiteSVM (Agave)',build:agaveBuild}],state:await readState()};},
    async move(cell,sequence){
      if (busy) throw Error('Another move is being processed');
      busy=true;
      try {
        const before=await readState();
        if (sequence!==before.sequence) return {status:'not-settled',reason:'The board changed. Refresh and try again.',state:before};
        const input=previewInput(before.board,cell);
        const current=await Promise.all([sha(cfg.binary),sha(cfg.leansol),sha(cfg.agave)]);
        if (current[0]!==binaryHash || current[1]!==leanBuild || current[2]!==agaveBuild) throw Error("A configured binary changed; restart the lane");
        const [lean,agave]=await Promise.all([
          run(cfg.leansol,['run',cfg.binary,'--data',input.instruction,'--full','--account',input.accounts[0]])
            .then(result=>({...parseLean(result),build:leanBuild})),
          run(cfg.agave,[],JSON.stringify({binary:cfg.binary,...input}))
            .then(({stdout})=>({...JSON.parse(stdout),build:agaveBuild})),
        ]);
        const receipt=matchingReceipts({program:cfg.program,game:cfg.game,sequence,cell,board:before.board,binaryHash,reports:[lean,agave]});
        if (receipt.status!=='agreed') return {...receipt,state:before};
        const player=players[Number(BigInt(sequence)%2n)];
        const selected=operators.slice(0,before.threshold);
        const ix=settleGame({program,game,player:player.publicKey,operators:selected.map(k=>k.publicKey),receipt});
        const signers=[...new Map([payer,player,...selected].map(k=>[k.address,k])).values()];
        const signature=await net.send(transaction([ix],signers,await net.blockhash()));
        const after=await readState();
        return {...receipt,status:'settled',cluster,signature,state:after,signers:selected.map(k=>b58encode(k.publicKey))};
      } finally {busy=false;}
    },
  };
}
