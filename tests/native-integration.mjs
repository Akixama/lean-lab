import {readFile,writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {presets,scenario,defaults} from '../public/model.mjs';
const base='http://127.0.0.1:4317',reports=[];
async function post(route,value){const r=await fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});const data=await r.json();if(!r.ok)throw Error(JSON.stringify(data));return data;}
for(const program of ['Counter','Vault']){
 const source=(await readFile(new URL('../public/examples/'+program+'.lean',import.meta.url),'utf8')).replaceAll('\r\n','\n');
 const build=await post('/api/build',{program,source});assert.ok(build.bytes>0);assert.ok(build.proofAudit.accepted);assert.ok(!build.proofAudit.output.includes('sorryAx'));
 console.log(program+' built: '+build.bytes+' bytes');
 for(const [id] of presets[program]){
  const report=await post('/api/native-run',{buildId:build.id,source,scenario:scenario(program,id)});
  assert.ok(report.lean);assert.ok(report.agave,report.comparisonError);assert.ok(report.comparison);
  assert.equal(report.comparison.match,program==='Vault'&&id==='drain'?false:true,`${program}/${id}: unexpected comparison result`);
  reports.push({program,preset:id,...report});console.log(program+'/'+id+': '+report.lean.outcome+'; '+(report.comparison.match?'agrees':'DIFFERS'));
 }
 if(program==='Counter'){
  const edited=source.replace('  processCounter acc progId ix.ptr ix.len','  log "lean-lab: edited source"\n  processCounter acc progId ix.ptr ix.len');
  const changed=await post('/api/build',{program,source:edited});assert.notEqual(changed.binaryHash,build.binaryHash);
  const report=await post('/api/native-run',{buildId:changed.id,source:edited,scenario:defaults.Counter});assert.ok(report.lean.logs.includes('lean-lab: edited source'));assert.ok(report.comparison.match);reports.push({preset:'edited-source',...report});
  const stale=await fetch(base+'/api/native-run',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({buildId:build.id,source:edited,scenario:defaults.Counter})});assert.equal(stale.status,409);
 }
}
const invalid=await fetch(base+'/api/build',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({program:'Counter',source:'this is invalid Lean'})});assert.equal(invalid.status,422);
await writeFile(new URL('../validation.json',import.meta.url),JSON.stringify({timestamp:new Date().toISOString(),reports},null,2));
console.log('Native integration checks complete; reports saved to validation.json');
