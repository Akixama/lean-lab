export function parseLean(run) {
  const output=run.stdout||'';
  const outcome=output.match(/^result\s+(.+)$/m)?.[1]?.trim();
  if(!outcome)throw Error(run.error||run.stderr||'Lean runtime did not return an execution report');
  const units=output.match(/^units\s+([\d,]+) of/m)?.[1];
  const accounts=[...output.matchAll(/^lab-account (\S+) (\d+) (\S+) (\S+)$/gm)].map(([,name,lamports,data,owner])=>({name,exists:true,lamports,data:data==='-'?'':data,owner}));
  if(!accounts.length)throw Error('Lean runtime is missing the Lean Lab account reporting patch');
  return {engine:'leansol',outcome:outcome==='success'?'success':'rejected',error:outcome==='success'?null:outcome,computeUnits:units?Number(units.replaceAll(',','')):null,logs:[...output.matchAll(/^log\s{7}(.*)$/gm)].map(m=>m[1]),accounts,output};
}
export function normalizeError(error){
  if(!error)return null;
  const instruction=error.match(/^InstructionError\(\d+, (.*)\)$/)?.[1]||error;
  return instruction.replace(/^Custom\((\d+)\)$/,'custom error $1');
}
export function compareReports(lean,agave){
  const checks=[];
  const add=(field,a,b)=>checks.push({field,lean:a,agave:b,match:JSON.stringify(a)===JSON.stringify(b)});
  add('Outcome',lean.outcome,agave.outcome);add('Error',normalizeError(lean.error),normalizeError(agave.error));
  add('Program logs',lean.logs,agave.logs);
  const names=[...new Set([...lean.accounts,...agave.accounts].map(a=>a.name))];
  for(const name of names){const a=lean.accounts.find(x=>x.name===name),b=agave.accounts.find(x=>x.name===name);add(name+'.exists',a?.exists??Boolean(a),b?.exists??Boolean(b));for(const field of ['lamports','data','owner'])add(name+'.'+field,a?.[field]??null,b?.[field]??null);}
  return {match:checks.every(c=>c.match),checks,computeUnits:{lean:lean.computeUnits,agave:agave.computeUnits},scope:'Same binary and instruction, supplied accounts and signer flags. Compares outcome, error, program logs, balances, data and owners. Compute units are reported separately; transaction fees and consensus are outside scope.'};
}
