import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {keypair} from '../../escrow/solana.mjs';
import {laneRpc,loadKey} from '../service.mjs';
import {publicKey} from '../sdk.mjs';

const [program,payerPath,counter,lean,agave,dir='.demo']=process.argv.slice(2);
if(!agave)throw Error('Usage: node live-lane/v2/configure.mjs PROGRAM PAYER_JSON COUNTER_SO LEANSOL_BIN AGAVE_RUNNER [PRIVATE_DATA_DIR]');
publicKey(program);
await loadKey(payerPath);
for(const f of [counter,lean,agave])await readFile(f);
const input={cluster:process.env.LIVE_LANE_CLUSTER??'devnet',rpc:process.env.LIVE_LANE_RPC};
const {net,cluster}=await laneRpc(input);
if(!(await net.account(program))?.executable)throw Error('V2 program has not been deployed to '+cluster);
const dataDir=resolve(dir==='.demo'?'live-lane/v2/.demo':dir);
await mkdir(dataDir,{recursive:true,mode:0o700});
const out=new URL('./local.json',import.meta.url);
try{
  await readFile(out);
  throw Error('V2 local.json already exists; refusing to replace it');
}catch(e){if(e.code!=='ENOENT')throw e;}
const operators=[];
for(let i=0;i<2;i++){
  const k=keypair(randomBytes(32));
  const p=join(dataDir,'operator-'+k.address+'.json');
  await writeFile(p,JSON.stringify([...k.seed,...k.publicKey]),{flag:'wx',mode:0o600});
  operators.push(p);
}
await writeFile(out,JSON.stringify({...input,program,payer:resolve(payerPath),operators,dataDir,
  counterBinary:resolve(counter),leansol:resolve(lean),agave:resolve(agave)},null,2)+'\n',{flag:'wx',mode:0o600});
console.log('Live Lane V2 configured for '+cluster+'. Run npm start and open #live-lane-v2.');
