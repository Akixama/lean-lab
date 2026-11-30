import http from 'node:http';
import {readFile,writeFile,mkdir,access} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {simulate,hex64} from './public/model.mjs';
import {parseLean,compareReports,compareThreeReports,compareFourReports} from './native-report.mjs';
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
function send(res,status,data){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));}
async function body(req){let s='';for await(const b of req){s+=b;if(s.length>200000)throw Error('Request too large');}return JSON.parse(s||'{}');}
const server=http.createServer(async(req,res)=>{try{
  if(!['127.0.0.1','localhost','[::1]'].includes((req.headers.host||'').replace(/:\d+$/,'')))return send(res,403,{error:'Localhost only'});
  if(req.headers.origin&&!['http://localhost:'+port,'http://127.0.0.1:'+port].includes(req.headers.origin))return send(res,403,{error:'Cross-origin requests are not allowed'});
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/api/status'){
    const [compiler,runtime,comparison,jitReady]=await Promise.all([available(lake),available(leansol),available(agave),available(jit)]);
    return send(res,200,{compiler,runtime,comparison,jit:jitReady,repo,platform:process.platform,toolchain:'Lean 4.36.0',detail:compiler?'Lean compiler detected. Build an example to verify the project.':'Lean is not installed. Reference scenarios are available; native builds require Lean 4.36.0.',runtimeDetail:runtime?'leansol is connected through the local Linux environment.':'The Lean runtime is not available. Check the local toolchain configuration.'});
  }
  if(req.method==='POST'&&url.pathname==='/api/build'){
    const b=await body(req);if(!['Counter','Vault'].includes(b.program)||typeof b.source!=='string')return send(res,400,{error:'Invalid source or program'});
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
      const compiled=await command(lake,['exe','lean-svm','build','Examples.'+mod,'Examples.'+b.program+'.entrypoint','-o',binary,'--dump-ir','--dump-asm']);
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
    const args=['run',build.binary,'--data',modeled.instruction,'--full'];accounts.forEach(x=>args.push('--account',x));const run=await command(leansol,args,{cwd:root,timeout:30000});
    if(run.error)return send(res,503,{error:run.error});
    const lean=parseLean(run);let comparison=null,agaveReport=null,comparisonError=null,jitReport=null,jitError=null,threeWay=null,jitLazy=null,jitLazyError=null,fourWay=null;
    if(agave){const other=await command(agave,[],{cwd:root,input:JSON.stringify({binary:build.binary,program:build.program,instruction:modeled.instruction,accounts}),timeout:30000});
      try{if(other.code!==0)throw Error(other.error||other.stderr||'Comparison runner failed');agaveReport=JSON.parse(other.stdout);comparison=compareReports(lean,agaveReport);}catch(e){comparisonError=e.message;}}
    if(await available(jit)){
      const input=mode=>JSON.stringify({binary:build.binary,program:build.program,instruction:modeled.instruction,accounts,mode});
      for(const mode of ['eager','lazy']){
        const other=await command(jit,[],{cwd:root,input:input(mode),timeout:30000});
        try{if(other.code!==0)throw Error(other.error||other.stderr||`JIT ${mode} runner failed`);const report=JSON.parse(other.stdout);if(report.mode!==mode)throw Error(`JIT runner returned the wrong mode: ${report.mode}`);if(mode==='eager')jitReport=report;else jitLazy=report;}catch(e){if(mode==='eager')jitError=e.message;else jitLazyError=e.message;}
      }
      if(agaveReport&&jitReport)threeWay=compareThreeReports(lean,agaveReport,jitReport);
      if(agaveReport&&jitReport&&jitLazy)fourWay=compareFourReports(lean,agaveReport,jitReport,jitLazy);
    }
    return send(res,200,{engine:'native',program:build.program,scenario:b.scenario,sourceHash:build.sourceHash,binaryHash:build.binaryHash,lean,agave:agaveReport,jit:jitReport,jitLazy,comparison,comparisonError,threeWay,fourWay,jitError,jitLazyError,timestamp:new Date().toISOString()});
  }
  if(req.method!=='GET')return send(res,404,{error:'Not found'});
  const rel=decodeURIComponent(url.pathname==='/'?'/index.html':url.pathname);const file=path.resolve(pub,'.'+rel);if(!file.startsWith(pub+path.sep))return send(res,403,{error:'Forbidden'});
  try{const bytes=await readFile(file);res.writeHead(200,{'Content-Type':({'.html':'text/html; charset=utf-8','.css':'text/css','.mjs':'text/javascript','.svg':'image/svg+xml','.lean':'text/plain'})[path.extname(file)]||'application/octet-stream','X-Content-Type-Options':'nosniff','Cache-Control':'no-cache'});res.end(bytes);}catch{return send(res,404,{error:'Not found'});}
}catch(e){send(res,400,{error:e.message});}});
server.listen(port,'127.0.0.1',()=>console.log(`Lean Lab is running at http://localhost:${port}`));
