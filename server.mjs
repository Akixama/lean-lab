import http from 'node:http';
import {readFile,writeFile,mkdir,access,rm} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn,spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {simulate,hex64} from './public/model.mjs';
import {parseLean,compareReports,compareThreeReports,compareFourReports} from './native-report.mjs';
import {harnessSource,casesText,parseOracle} from './fuzz/lean-oracle.mjs';
import {runCampaign} from './fuzz/campaign.mjs';
import {openLane} from './live-lane/service.mjs';
import {openV2} from './live-lane/v2/service.mjs';
import {validateFixture} from './watchtower/fixture.mjs';
const root=path.dirname(fileURLToPath(import.meta.url)),pub=path.join(root,'public');
const port=Number(process.env.PORT||4317),repo=process.env.LEAN_SVM_ROOT||path.resolve(root,'../../work/lean-svm');
let config={};try{config=JSON.parse(await readFile(path.join(root,'toolchain.local.json'),'utf8'));}catch{}
const lake=process.env.LEAN_LAKE||config.lake||'lake',leansol=process.env.LEANSOL_BIN||config.leansol,agave=process.env.LEAN_LAB_AGAVE_RUNNER||config.agave;
const jit=process.env.LEAN_LAB_JIT_RUNNER||config.jit||path.join(root,'native','target','release',process.platform==='win32'?'lean-lab-jit.exe':'lean-lab-jit');
const distro=process.env.LEAN_LAB_WSL||config.wsl;
const linuxPath=p=>p.replace(/^([A-Za-z]):[\\/]/,(_,drive)=>'/mnt/'+drive.toLowerCase()+'/').replaceAll('\\','/');
const builds=new Map();let building=false;
const sha=s=>createHash('sha256').update(s).digest('hex');
async function command(exe,args,{cwd=repo,input,timeout=600000}={}){return new Promise(resolve=>{let out='',err='',done=false;let p;const finish=(code,error)=>{if(done)return;done=true;clearTimeout(timer);resolve({code,stdout:out,stderr:err,error});};const timer=setTimeout(()=>{p?.kill();finish(-1,'Command timed out');},timeout);try{const inLinux=distro&&(exe===lake||exe===leansol);if(inLinux){args=['-d',distro,'--cd',linuxPath(cwd),'--exec',exe,...args.map(linuxPath)];exe='wsl.exe';}p=spawn(exe,args,{cwd,shell:false,windowsHide:true});p.stdout.on('data',d=>{out+=d;if(out.length>2000000){p.kill();finish(-1,'Output limit exceeded');}});p.stderr.on('data',d=>{err+=d;if(err.length>2000000){p.kill();finish(-1,'Output limit exceeded');}});p.on('error',e=>finish(-1,e.message));p.on('close',code=>finish(code));p.stdin.end(input||'');}catch(e){finish(-1,e.message);}});}
async function available(exe){if(!exe)return false;const r=await command(exe,[exe===leansol?'--help':'--version'],{cwd:root,timeout:distro&&(exe===lake||exe===leansol)?20000:5000});return !r.error&&r.code===0;}
async function runEngines(build,instruction,accounts){
  const args=['run',build.binary,'--data',instruction,'--full'];accounts.forEach(x=>args.push('--account',x));const run=await command(leansol,args,{cwd:root,timeout:30000});
  if(run.error)return {error:run.error};
  const lean=parseLean(run,accounts.length===0);let comparison=null,agaveReport=null,comparisonError=null,jitReport=null,jitError=null,threeWay=null,jitLazy=null,jitLazyError=null,fourWay=null;
  if(agave){const other=await command(agave,[],{cwd:root,input:JSON.stringify({binary:build.binary,program:build.program,instruction,accounts}),timeout:30000});
    try{if(other.code!==0)throw Error(other.error||other.stderr||'Comparison runner failed');agaveReport=JSON.parse(other.stdout);comparison=compareReports(lean,agaveReport);}catch(e){comparisonError=e.message;}}
  if(await available(jit)){
    const input=mode=>JSON.stringify({binary:build.binary,program:build.program,instruction,accounts,mode});
    for(const mode of ['eager','lazy']){
      const other=await command(jit,[],{cwd:root,input:input(mode),timeout:30000});
      try{if(other.code!==0)throw Error(other.error||other.stderr||`JIT ${mode} runner failed`);const report=JSON.parse(other.stdout);if(report.mode!==mode)throw Error(`JIT runner returned the wrong mode: ${report.mode}`);if(mode==='eager')jitReport=report;else jitLazy=report;}catch(e){if(mode==='eager')jitError=e.message;else jitLazyError=e.message;}
    }
    if(agaveReport&&jitReport)threeWay=compareThreeReports(lean,agaveReport,jitReport);
    if(agaveReport&&jitReport&&jitLazy)fourWay=compareFourReports(lean,agaveReport,jitReport,jitLazy);
  }
  return {lean,agave:agaveReport,jit:jitReport,jitLazy,comparison,comparisonError,threeWay,fourWay,jitError,jitLazyError};
}
let fuzz=null,programCheck=null,replayCheck=null;
// Model features differ between lean-svm revisions; detect them from the checkout in use.
let runtimeSource='';try{runtimeSource=await readFile(path.join(repo,'LeanSVM','Runtime.lean'),'utf8');}catch{}
const modelOptions={callerProgramId:/callerProgramId\s*:/.test(runtimeSource)};
const certify=process.env.LEAN_LAB_CERTIFY==='1';
// Campaign results go under fuzz-results/, or a subfolder when fuzzing another lean-svm revision.
const resultsDir=process.env.LEAN_LAB_RESULTS_DIR||'fuzz-results';
const svmRevision=(spawnSync('git',['-C',repo,'rev-parse','--short','HEAD'],{encoding:'utf8'}).stdout||'').trim();
// Bundled lean-svm examples the server will build. Counter and Vault also have playground scenarios.
const PROGRAMS=['Counter','Vault','Amm','BondingCurve','DutchAuction','Lending','CompilerRegression','HashCheck','Noop'];
// Runs the program's Lean definition on each case's exact input buffer (see fuzz/lean-oracle.mjs).
async function runOracle(build,list){
  if(!Array.isArray(list)||!list.length||list.length>400)throw Error('Send between 1 and 400 cases.');
  const cases=list.map((c,i)=>({...validateCase(c),id:String(i)}));const mod='Lab'+build.id,harness=path.join(repo,'build',mod+'Oracle.lean'),input=path.join(repo,'build',mod+'Oracle-'+randomUUID().slice(0,8)+'.txt');
  await writeFile(harness,harnessSource(mod,build.program,modelOptions));await writeFile(input,casesText(cases));
  try{const run=await command(lake,['env','lean','--run',harness,input],{timeout:600000});
    const reports=parseOracle(run.stdout,cases);if(run.code!==0||reports.some(r=>!r))throw Error('Lean oracle failed: '+(run.stdout+run.stderr+(run.error||'')).slice(-2000));
    return reports;}finally{await rm(input,{force:true});}
}
// Raw fuzz cases: account metas and instruction bytes. Names map to sha256 keys in every engine.
function validateCase(c){
  const name=/^([a-z][a-z0-9-]{0,31}|[1-9A-HJ-NP-Za-km-z]{32,44})$/,u64=v=>/^\d{1,20}$/.test(v)&&BigInt(v)<(1n<<64n);
  if(!c||typeof c.instruction!=='string'||!/^([0-9a-f]{2}){0,1232}$/.test(c.instruction))throw Error('Instruction must be lowercase hex, at most 1232 bytes.');
  if(!Array.isArray(c.accounts)||c.accounts.length>16)throw Error('Use at most 16 accounts.');
  const accounts=c.accounts.map(a=>{
    if(!a||!name.test(a.name)||['program','system'].includes(a.name))throw Error('Invalid account name.');
    if(!(['program','system'].includes(a.owner)||name.test(a.owner)))throw Error('Invalid account owner.');
    if(!u64(String(a.lamports)))throw Error('Lamports must be a UInt64.');
    if(typeof a.data!=='string'||!/^([0-9a-f]{2}){0,4096}$/.test(a.data))throw Error('Account data must be lowercase hex, at most 4096 bytes.');
    return {name:a.name,owner:a.owner,lamports:String(a.lamports),data:a.data,signer:Boolean(a.signer),writable:Boolean(a.writable)};
  });
  return {instruction:c.instruction,accounts};
}
function send(res,status,data){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));}
async function body(req,limit=200000){let s='';for await(const b of req){s+=b;if(s.length>limit)throw Error('Request too large');}return JSON.parse(s||'{}');}
let liveLane;
async function localLane(){
  if (!liveLane) liveLane=(async()=>{
    const cfg=await readFile(path.join(root,'live-lane','local.json'),'utf8');
    return openLane(JSON.parse(cfg));
  })().catch(e=>{liveLane=null;throw e;});
  return liveLane;
}
let liveV2;
async function localV2(){
  if (!liveV2) liveV2=(async()=>{
    const cfg=await readFile(path.join(root,'live-lane','v2','local.json'),'utf8');
    return openV2(JSON.parse(cfg));
  })().catch(e=>{liveV2=null;throw e;});
  return liveV2;
}
async function binaryBody(req){const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>4_000_000)throw Error('Program exceeds the 4 MB limit');chunks.push(chunk);}const bytes=Buffer.concat(chunks);if(bytes.length<20||bytes.toString('ascii',0,4)!=='\x7fELF'||bytes.readUInt16LE(18)!==247)throw Error('Choose a compiled Solana sBPF .so file');return bytes;}
function startProgramCheck(bytes,mode){
  const id=randomUUID(),dir=path.join(root,'watchtower','.work','program-check');
  programCheck={id,phase:'running',mode,startedAt:new Date().toISOString(),message:'Saving program binary'};
  (async()=>{
    await mkdir(dir,{recursive:true});
    const binary=path.join(dir,`program-${sha(bytes).slice(0,16)}.so`),output=path.join(dir,`${id}.json`);
    await writeFile(binary,bytes);
    const args=[path.join(root,'watchtower','check-program.mjs'),binary,'--target','lean-svm-jit','--scale',mode==='full'?'5':'1','--output',output];
    const child=spawn(process.execPath,args,{cwd:root,shell:false,windowsHide:true});
    let log='';const collect=chunk=>{log=(log+chunk.toString()).slice(-20000);const lines=log.trim().split(/\r?\n/);programCheck.message=lines.at(-1)?.slice(0,240)||'Checking program';};
    child.stdout.on('data',collect);child.stderr.on('data',collect);
    const code=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',resolve);});
    if(code!==0)throw Error(log.slice(-1200)||`Program check exited ${code}`);
    const result=JSON.parse(await readFile(output,'utf8'));
    programCheck={...programCheck,phase:'done',finishedAt:new Date().toISOString(),message:'Program check complete',result};
  })().catch(e=>{programCheck={...programCheck,phase:'failed',finishedAt:new Date().toISOString(),error:e.message,message:'Program check failed'};});
  return id;
}
function startReplay(fixture){
  const id=randomUUID(),dir=path.join(root,'watchtower','.work','replay-jobs');
  replayCheck={id,phase:'running',startedAt:new Date().toISOString(),message:'Preparing transaction fixture'};
  (async()=>{
    await mkdir(dir,{recursive:true});
    const input=path.join(dir,`${id}.fixture.json`),output=path.join(dir,`${id}.result.json`);
    await writeFile(input,JSON.stringify(fixture));
    const child=spawn(process.execPath,[path.join(root,'watchtower','replay.mjs'),input,'--output',output],{cwd:root,shell:false,windowsHide:true});
    let log='';const collect=chunk=>{log=(log+chunk.toString()).slice(-20000);replayCheck.message=log.trim().split(/\r?\n/).at(-1)?.slice(0,240)||'Replaying transaction';};
    child.stdout.on('data',collect);child.stderr.on('data',collect);
    const code=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',resolve);});
    if(code!==0)throw Error(log.slice(-1500)||`Replay exited ${code}`);
    const result=JSON.parse(await readFile(output,'utf8'));
    replayCheck={...replayCheck,phase:'done',finishedAt:new Date().toISOString(),message:'Replay complete',fixture,result};
  })().catch(e=>{replayCheck={...replayCheck,phase:'failed',finishedAt:new Date().toISOString(),error:e.message,message:'Replay failed'};});
  return id;
}
const server=http.createServer(async(req,res)=>{try{
  if(!['127.0.0.1','localhost','[::1]'].includes((req.headers.host||'').replace(/:\d+$/,'')))return send(res,403,{error:'Localhost only'});
  if(req.headers.origin&&!['http://localhost:'+port,'http://127.0.0.1:'+port].includes(req.headers.origin))return send(res,403,{error:'Cross-origin requests are not allowed'});
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/api/live-lane/v2'&&req.method==='GET'){
    try{return send(res,200,await (await localV2()).status());}
    catch(e){return send(res,200,{enabled:false,reason:e.code==='ENOENT'?'Set up V2 first. See live-lane/v2/README.md.':'V2 setup or RPC unavailable.'});}
  }
  const v2=url.pathname.match(/^\/api\/live-lane\/v2\/(counter(?:\/add)?|auction\/(?:open|settle))$/);
  if(v2&&req.method==='POST'){
    if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return send(res,415,{error:'JSON required'});
    const b=await body(req),lane=await localV2();
    const result=await ({
      'counter':()=>lane.createCounter(),
      'counter/add':()=>lane.add(b.amount,b.sequence),
      'auction/open':()=>lane.seal(b.bidA,b.bidB),
      'auction/settle':()=>lane.prove(b.auction)
    })[v2[1]]();
    return send(res,200,result);
  }
  if(url.pathname==='/api/live-lane'&&req.method==='GET'){
    try {return send(res,200,await (await localLane()).status());}
    catch(e){return send(res,200,{enabled:false,reason:e.code==='ENOENT'?'Set up a devnet game first. See live-lane/README.md.':'Live Lane setup or RPC unavailable.'});}
  }
  if(url.pathname==='/api/live-lane/move'&&req.method==='POST'){
    if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return send(res,415,{error:'JSON required'});
    const b=await body(req);
    if(!Number.isInteger(b.cell)||b.cell<0||b.cell>8||typeof b.sequence!=='string'||!/^(0|[1-9]\d{0,19})$/.test(b.sequence))
      return send(res,400,{error:'Invalid move'});
    const result=await (await localLane()).move(b.cell,b.sequence);
    return send(res,200,result);
  }
  if(url.pathname==='/api/status'){
    const [compiler,runtime,comparison,jitReady]=await Promise.all([available(lake),available(leansol),available(agave),available(jit)]);
    return send(res,200,{compiler,runtime,comparison,jit:jitReady,repo,platform:process.platform,toolchain:'Lean 4.36.0',detail:compiler?'Lean compiler detected. Build an example to verify the project.':'Lean is not installed. Reference scenarios are available; native builds require Lean 4.36.0.',runtimeDetail:runtime?'leansol is connected through the local Linux environment.':'The Lean runtime is not available. Check the local toolchain configuration.'});
  }
  if(req.method==='POST'&&url.pathname==='/api/program-check'){
    if(programCheck?.phase==='running'||replayCheck?.phase==='running')return send(res,409,{error:'A runtime check is already running.'});
    const mode=url.searchParams.get('mode')||'quick';
    if(!['quick','full'].includes(mode))return send(res,400,{error:'Mode must be quick or full.'});
    const bytes=await binaryBody(req);
    return send(res,202,{id:startProgramCheck(bytes,mode),phase:'running'});
  }
  if(req.method==='GET'&&url.pathname==='/api/program-check')return send(res,200,programCheck||{phase:'idle'});
  if(req.method==='GET'&&url.pathname==='/api/replay/example')return send(res,200,JSON.parse(await readFile(path.join(root,'watchtower','fixtures','system-transfer.json'),'utf8')));
  if(req.method==='POST'&&url.pathname==='/api/replay'){
    if(programCheck?.phase==='running'||replayCheck?.phase==='running')return send(res,409,{error:'A runtime check is already running.'});
    const fixture=await body(req,6_000_000);
    validateFixture(fixture);
    return send(res,202,{id:startReplay(fixture),phase:'running'});
  }
  if(req.method==='GET'&&url.pathname==='/api/replay')return send(res,200,replayCheck||{phase:'idle'});
  if(req.method==='POST'&&url.pathname==='/api/build'){
    const b=await body(req);if(!PROGRAMS.includes(b.program)||typeof b.source!=='string'||!b.source.includes('namespace Examples.'+b.program))return send(res,400,{error:'Invalid source or program'});
    const cached=[...builds.values()].find(x=>x.program===b.program&&x.sourceHash===sha(b.source));if(cached)return send(res,200,{...cached,binary:undefined});
    if(building)return send(res,409,{error:'A build is already running.'});
    if(!await available(lake))return send(res,503,{error:'Native compiler is unavailable. Install Lean 4.36.0 and set LEAN_LAKE. No compilation or proof check was performed.'});
    building=true;try{
      await mkdir(path.join(repo,'Examples'),{recursive:true});await mkdir(path.join(repo,'build'),{recursive:true});
      const id=randomUUID().replaceAll('-',''),mod='Lab'+id;
      await writeFile(path.join(repo,'Examples',mod+'.lean'),b.source);
      const check=await command(lake,['build','Examples.'+mod,'lean-svm']);
      if(check.code!==0)return send(res,422,{error:'Lean build failed',output:check.stdout+check.stderr+(check.error||'')});
      const binary=path.join(repo,'build',mod+'.so');
      const compiled=await command(lake,['exe','lean-svm','build','Examples.'+mod,'Examples.'+b.program+'.entrypoint','-o',binary,'--dump-ir','--dump-asm',...(certify?['--certify']:[])]);
      if(compiled.code!==0)return send(res,422,{error:'sBPF compilation failed',output:compiled.stdout+compiled.stderr+(compiled.error||'')});
      const theoremNames=[...b.source.matchAll(/^theorem\s+([A-Za-z_][A-Za-z_0-9]*)/gm)].map(m=>'Examples.'+b.program+'.'+m[1]);
      const auditFile=path.join(repo,'build',mod+'Audit.lean');
      await writeFile(auditFile,'import Examples.'+mod+'\n'+theoremNames.map(n=>'#print axioms '+n).join('\n'));
      const audit=await command(lake,['env','lean',auditFile]);
      const bytes=await readFile(binary);const record={id,program:b.program,sourceHash:sha(b.source),binaryHash:sha(bytes),bytes:bytes.length,binary,output:check.stdout+check.stderr+compiled.stdout+compiled.stderr,proofAudit:{accepted:audit.code===0,output:audit.stdout+audit.stderr,theorems:theoremNames},proofStatus:'Lean accepted this module and compiled its entrypoint. This does not establish that every desired property is proved; inspect the statements, warnings and assumptions.'};builds.set(id,record);return send(res,200,{...record,binary:undefined});
    }finally{building=false;}
  }
  if(req.method==='GET'&&url.pathname.startsWith('/api/artifacts/')){
    const build=builds.get(url.pathname.split('/').pop());if(!build)return send(res,404,{error:'Build not found'});
    res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':`attachment; filename="${build.program.toLowerCase()}.so"`});return res.end(await readFile(build.binary));
  }
  if(req.method==='POST'&&url.pathname==='/api/native-run'){
    const b=await body(req),build=builds.get(b.buildId);if(!build||build.sourceHash!==sha(b.source||''))return send(res,409,{error:'Build the current source before native execution.'});
    const modeled=simulate(build.program,b.scenario);if(!leansol)return send(res,503,{error:'leansol is not configured. Set LEANSOL_BIN before native execution.'});
    const s=b.scenario,hash=x=>sha(x),flags=(sign,w)=>`${sign?'s':''}${w?'w':''}`;
    let accounts=build.program==='Counter'?[`counter:${s.owner?'program':'system'}:1000000:${hex64(s.value)}:${flags(s.signer,s.writable)}`]:[`authority:system:1000000::${flags(s.signer,false)}`,`vault:${s.owner?'program':'system'}:${s.value}:${hash(s.authority?'authority':'stranger')}:${flags(false,s.writable)}`,s.alias?`vault:${s.owner?'program':'system'}:${s.value}:${hash(s.authority?'authority':'stranger')}:${flags(false,s.destWritable)}`:`destination:system:${s.destination}::${flags(false,s.destWritable)}`];
    const r=await runEngines(build,modeled.instruction,accounts);if(r.error)return send(res,503,{error:r.error});
    return send(res,200,{engine:'native',program:build.program,scenario:b.scenario,sourceHash:build.sourceHash,binaryHash:build.binaryHash,...r,timestamp:new Date().toISOString()});
  }
  if(req.method==='POST'&&url.pathname==='/api/fuzz-run'){
    const b=await body(req),build=builds.get(b.buildId);if(!build||build.sourceHash!==sha(b.source||''))return send(res,409,{error:'Build the current source before fuzzing.'});
    if(!leansol)return send(res,503,{error:'leansol is not configured.'});
    const c=validateCase(b.case);const r=await runEngines(build,c.instruction,c.accounts.map(a=>`${a.name}:${a.owner}:${a.lamports}:${a.data}:${a.signer?'s':''}${a.writable?'w':''}`));
    if(r.error)return send(res,503,{error:r.error});return send(res,200,{case:c,...r});
  }
  if(req.method==='POST'&&url.pathname==='/api/lean-oracle'){
    const b=await body(req),build=builds.get(b.buildId);if(!build||build.sourceHash!==sha(b.source||''))return send(res,409,{error:'Build the current source before running the Lean oracle.'});
    if(!Array.isArray(b.cases)||!b.cases.length||b.cases.length>400)return send(res,400,{error:'Send between 1 and 400 cases.'});
    return send(res,200,{reports:await runOracle(build,b.cases)});
  }
  if(req.method==='POST'&&url.pathname==='/api/fuzz/start'){
    const b=await body(req),build=builds.get(b.buildId);if(!build||build.sourceHash!==sha(b.source||''))return send(res,409,{error:'Build the current source before fuzzing.'});
    if(fuzz&&!['done','failed'].includes(fuzz.phase))return send(res,409,{error:'A fuzz campaign is already running.'});
    const cases=Math.min(Math.max(Number(b.cases)||200,10),5000),seed=Number(b.seed)||Math.floor(Math.random()*1e9);
    fuzz={program:build.program,seed,total:cases,done:0,phase:'starting',findings:[],binaryHash:build.binaryHash,sourceHash:build.sourceHash};
    const exec={engines:async c=>{const v=validateCase(c),r=await runEngines(build,v.instruction,v.accounts.map(a=>`${a.name}:${a.owner}:${a.lamports}:${a.data}:${a.signer?'s':''}${a.writable?'w':''}`));if(r.error)throw Error(r.error);return {leansol:r.lean,litesvm:r.agave,'jit-eager':r.jit,'jit-lazy':r.jitLazy};},oracle:cs=>runOracle(build,cs)};
    runCampaign({program:build.program,cases,seed,source:b.source},exec,s=>{fuzz={...s,binaryHash:build.binaryHash,sourceHash:build.sourceHash};})
      .then(async s=>{await mkdir(path.join(root,resultsDir),{recursive:true});const out=JSON.stringify({...fuzz,toolchain:{lean:'4.36.0',leanSvm:svmRevision,certify,jit:'b79f99d',litesvm:'0.18.2'}},null,1);const name=`${s.program.toLowerCase()}-${s.seed}.json`;await writeFile(path.join(root,resultsDir,name),out);await writeFile(path.join(root,resultsDir,'latest.json'),out);fuzz.saved=resultsDir+'/'+name;})
      .catch(e=>{fuzz={...fuzz,phase:'failed',error:e.message};});
    return send(res,202,{started:true,seed,cases});
  }
  if(url.pathname==='/api/fuzz/status'){
    if(fuzz)return send(res,200,fuzz);
    try{return send(res,200,JSON.parse(await readFile(path.join(root,resultsDir,'latest.json'),'utf8')));}catch{return send(res,200,{phase:'idle'});}
  }
  // Watchtower: runtime conformance results per target commit (written by watchtower/watch.mjs).
  if(req.method==='GET'&&url.pathname==='/api/watchtower'){
    try{return send(res,200,JSON.parse(await readFile(path.join(root,'watchtower','results','index.json'),'utf8')));}catch{return send(res,200,{targets:[]});}
  }
  const wt=url.pathname.match(/^\/api\/watchtower\/([a-z0-9-]{1,40})\/([0-9a-f]{40})$/);
  if(req.method==='GET'&&wt){
    try{return send(res,200,JSON.parse(await readFile(path.join(root,'watchtower','results',wt[1],wt[2]+'.json'),'utf8')));}catch{return send(res,404,{error:'No result for that commit'});}
  }
  if(req.method!=='GET')return send(res,404,{error:'Not found'});
  const rel=decodeURIComponent(url.pathname==='/'?'/index.html':url.pathname);const file=path.resolve(pub,'.'+rel);if(!file.startsWith(pub+path.sep))return send(res,403,{error:'Forbidden'});
  try{const bytes=await readFile(file);res.writeHead(200,{'Content-Type':({'.html':'text/html; charset=utf-8','.css':'text/css','.mjs':'text/javascript','.svg':'image/svg+xml','.lean':'text/plain'})[path.extname(file)]||'application/octet-stream','X-Content-Type-Options':'nosniff','Cache-Control':'no-cache'});res.end(bytes);}catch{return send(res,404,{error:'Not found'});}
}catch(e){send(res,400,{error:e.message});}});
server.listen(port,'127.0.0.1',()=>console.log(`Lean Lab is running at http://localhost:${port}`));
