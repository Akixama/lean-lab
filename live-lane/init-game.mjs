import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {resolve} from 'node:path';
import {createAccount, keypair, transaction} from '../escrow/solana.mjs';
import {GAME_SIZE, initializeGame, publicKey} from './sdk.mjs';
import {laneRpc, loadKey} from './service.mjs';

const [programAddress,payerFile,binary,leansol,agave] = process.argv.slice(2);
if (!agave) throw Error('Usage: node live-lane/init-game.mjs PROGRAM_ID PAYER_JSON GAME_SO LEANSOL_BIN AGAVE_RUNNER');
const program=publicKey(programAddress);
await Promise.all([binary,leansol,agave].map(file=>readFile(file)));
const payer=await loadKey(payerFile);
const opts={cluster:process.env.LIVE_LANE_CLUSTER??"devnet",rpc:process.env.LIVE_LANE_RPC};
const {net,cluster}=await laneRpc(opts);
if(!(await net.account(programAddress))?.executable) throw Error("Deploy the settlement program to "+cluster+" first");
const cfgFile=new URL('./local.json',import.meta.url);
try {await readFile(cfgFile); throw Error('local.json already exists; refusing to overwrite it');}
catch(e){if(e.code!=='ENOENT')throw e;}
const dir=new URL('./.keys/',import.meta.url);
await mkdir(dir,{recursive:true,mode:0o700});
async function newKey(label){
  const kp=keypair(randomBytes(32));
  const url=new URL(label+'-'+kp.address+'.json',dir);
  await writeFile(url,JSON.stringify([...kp.seed,...kp.publicKey]),{mode:0o600,flag:'wx'});
  return kp;
}
const [game,x,o,a,b]=await Promise.all(['game','player-x','player-o','lean','agave'].map(newKey));
const base=f=>resolve('live-lane/.keys/'+f);
const rent=await net.rentExempt(GAME_SIZE);
const ix=initializeGame({program,game:game.publicKey,players:[x.publicKey,o.publicKey],operators:[a.publicKey,b.publicKey]});
const signature=await net.send(transaction([
  createAccount(payer.publicKey,game.publicKey,rent,GAME_SIZE,program),ix
],[payer,game],await net.blockhash()));
const cfg={...opts,program:programAddress,game:game.address,payer:resolve(payerFile),players:[base('player-x-'+x.address+'.json'),base('player-o-'+o.address+'.json')],operators:[base('lean-'+a.address+'.json'),base('agave-'+b.address+'.json')],binary:resolve(binary),leansol:resolve(leansol),agave:resolve(agave)};
await writeFile(cfgFile,JSON.stringify(cfg,null,2)+'\n',{mode:0o600,flag:'wx'});
console.log('Game:',game.address,'\n'+cluster+' initialization:',signature,'\nRun npm start and open Live Lane.');
