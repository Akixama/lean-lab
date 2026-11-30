export const MAX = (1n << 64n) - 1n;
export function u64(value, label='Value') {
  if (!/^\d+$/.test(String(value))) throw new Error(`${label} must be an unsigned whole number.`);
  const n=BigInt(value); if(n>MAX) throw new Error(`${label} exceeds UInt64 maximum.`); return n;
}
export function hex64(value){let n=u64(value);return Array.from({length:8},(_,i)=>Number(n>>BigInt(i*8)&255n).toString(16).padStart(2,'0')).join('');}
export const defaults = {
  Counter:{operation:'increment',value:'999',amount:'1',writable:true,owner:true,signer:false},
  Vault:{operation:'transfer',value:'10000000',destination:'2000000',amount:'3500000',writable:true,destWritable:true,owner:true,signer:true,authority:true,alias:false}
};
export const presets = {
  Counter:[['increment','Increment counter',{}],['overflow','Overflow boundary',{value:MAX.toString()}],['owner','Wrong owner',{owner:false}],['reset','Reset without signature',{operation:'reset',signer:false}],['readonly','Read-only account',{writable:false}]],
  Vault:[['transfer','Transfer lamports',{}],['drain','Withdraw exact balance',{amount:'10000000'}],['funds','One lamport over balance',{amount:'10000001'}],['signer','Missing signature',{signer:false}],['alias','Aliased destination',{alias:true}],['overflow','Destination overflow',{destination:MAX.toString()}]]
};
export function scenario(program,id){const p=presets[program].find(x=>x[0]===id);if(!p)throw Error('Unknown scenario');return {...defaults[program],...p[2]};}
export function simulate(program,s){
  if(!defaults[program])throw Error('Unknown program');
  const value=u64(s.value,'Account value'),amount=u64(s.amount,'Amount');
  const dest=program==='Vault'?u64(s.destination,'Destination balance'):0n;
  const checks=[];let failure=null;
  const check=(name,ok,error)=>{if(failure)return;checks.push({name,ok});if(!ok)failure=error;};
  let after=value,afterDest=dest;
  if(program==='Counter'){
    check('Account is writable',s.writable,'invalidAccountData');
    check('Account owner matches program',s.owner,'illegalOwner');
    check('Instruction is supported',['init','increment','add','reset'].includes(s.operation),'invalidInstructionData');
    if(s.operation==='reset')check('Reset is signed',s.signer,'missingRequiredSignature');
    const delta=s.operation==='increment'?1n:amount;
    if(['increment','add'].includes(s.operation))check('UInt64 addition does not overflow',value+delta<=MAX,'arithmeticOverflow');
    if(!failure)after=['init','reset'].includes(s.operation)?0n:value+delta;
  }else{
    check('Authority signed the instruction',s.signer,'missingRequiredSignature');
    check('Source is writable',s.writable,'invalidAccountData');
    check('Destination is writable',s.destWritable,'invalidAccountData');
    check('Vault owner matches program',s.owner,'illegalOwner');
    check('Source and destination are distinct',!s.alias,'invalidArgument');
    check('Stored authority matches signer',s.authority,'illegalOwner');
    check('Vault has sufficient lamports',value>=amount,'insufficientFunds');
    check('Destination addition does not overflow',dest+amount<=MAX,'arithmeticOverflow');
    if(!failure){after=value-amount;afterDest=dest+amount;}
  }
  const changes=[{account:program==='Counter'?'counter':'vault',field:program==='Counter'?'data.count':'lamports',before:value.toString(),after:after.toString()}];
  if(program==='Vault')changes.push({account:'destination',field:'lamports',before:(s.alias?value:dest).toString(),after:(s.alias?after:afterDest).toString()});
  const op={init:'00',increment:'01',add:'02',reset:'03'}[s.operation];
  return {engine:'reference-model',program,outcome:failure?'rejected':'success',error:failure,checks,changes,computeUnits:null,instruction:program==='Vault'?hex64(amount):op+(s.operation==='add'?hex64(amount):''),logs:!failure&&program==='Vault'?['lean-svm: vault transfer ok']:[],assumptions:['Fixed account layout and instruction encoding.','JavaScript reference model of the bundled example; no Lean or sBPF execution.','Does not model arbitrary memory, transaction fees, or CPI.']};
}
