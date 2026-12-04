import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {b58encode} from '../../escrow/solana.mjs';
import {parseLean} from '../../native-report.mjs';
import {MAX_APP_STATE,appAddress,bytes,sequenceValue} from './sdk.mjs';

export const ENGINE_ABI='lean-lab/public-app-transition/v2';
export const MAX_ACTION_BYTES=256;
const ACCOUNT='live-lane-app';
const LAMPORTS='10000000';
const hash=data=>createHash('sha256').update(data).digest();
const OWNER=b58encode(hash('program-under-test'));
const sha=async(file,max)=>{
  const metadata=await stat(file);
  if (!metadata.isFile()||metadata.size===0||metadata.size>max) throw Error('Invalid application binary or runtime executable');
  const data=await readFile(file);
  if (data.length===0||data.length>max) throw Error('Invalid application binary or runtime executable');
  return {data,digest:hash(data).toString('hex')};
};
function execute(executable,args,input) {
  return new Promise((resolve,reject)=>{
    const child=execFile(executable,args,{timeout:20_000,maxBuffer:512*1024,windowsHide:true},(err,stdout)=>{
      if (err) reject(Error('App runtime process failed or exceeded limits'));
      else resolve(stdout);
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(input);
  });
}
function outcome(report,engine,build,length) {
  const accounts=report?.accounts;
  const account=Array.isArray(accounts)&&accounts.length===1?accounts[0]:null;
  const valid=report?.engine===engine&&report.outcome==='success'&&account?.name===ACCOUNT&&account.exists===true&&
    account.owner===OWNER&&account.lamports===LAMPORTS&&typeof account.data==='string'&&
    account.data.length===length*2&&/^(?:[0-9a-f]{2})+$/.test(account.data);
  // Include only agreed ABI fields. Do not relay arbitrary runtime text/control characters.
  return {engine,build,status:valid?'success':'rejected',nextState:valid?account.data:null};
}
export async function runAppEngines({binary,leansol,agave,expectedBinaryHash,app,sequence,state,action}) {
  const address=appAddress(app),seq=sequenceValue(sequence).toString();
  const starting=bytes(state,1,MAX_APP_STATE,'starting state');
  const actionData=bytes(action,0,MAX_ACTION_BYTES,'application action');
  const expected=bytes(expectedBinaryHash,32,32,'registered binary hash').toString('hex');
  const [application,leanBuild,agaveBuild]=await Promise.all([sha(binary,2*1024*1024),sha(leansol,128*1024*1024),sha(agave,128*1024*1024)]);
  if (application.digest!==expected) throw Error('Application binary does not match the registered SHA-256');
  if (leanBuild.digest===agaveBuild.digest) throw Error('Independent Lean Client and LiteSVM executables required');
  // Use a private immutable snapshot of the verified ELF for both processes.
  const dir=await mkdtemp(join(tmpdir(),'lean-app-v2-'));
  try {
    const snapshot=join(dir,'transition.so');
    await writeFile(snapshot,application.data,{flag:'wx',mode:0o400});
    const instruction=actionData.toString('hex');
    const slot=starting.toString('hex');
    const accounts=[ACCOUNT+':program:'+LAMPORTS+':'+slot+':w'];
    const [lean,reference]=await Promise.allSettled([
      execute(resolve(leansol),['run',snapshot,'--data',instruction,'--full','--account',accounts[0]])
        .then(stdout=>parseLean({stdout})),
      execute(resolve(agave),[],JSON.stringify({binary:snapshot,instruction,accounts})).then(JSON.parse),
    ]);
    const clean=(result,engine,build)=>result.status==='fulfilled'?outcome(result.value,engine,build,starting.length):{engine,build,status:'error',nextState:null};
    const reports=[clean(lean,'leansol',leanBuild.digest),clean(reference,'litesvm',agaveBuild.digest)];
    const receipt={abi:ENGINE_ABI,app:address,sequence:seq,binaryHash:expected,state:slot,action:instruction,engines:reports};
    if (reports.some(r=>r.status!=='success')||reports[0].nextState!==reports[1].nextState)
      return {status:'not-settled',reason:'Both runtimes did not agree on a valid state transition',receipt};
    return {status:'agreed',nextState:Buffer.from(reports[0].nextState,'hex'),receiptHash:hash(JSON.stringify(receipt)).toString('hex'),receipt};
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
}
