import test from 'node:test';
import assert from 'node:assert/strict';
import {parseLean,compareReports,compareThreeReports,compareFourReports} from '../native-report.mjs';
test('Parses exact UInt64 account values and empty data',()=>{
 const r=parseLean({stdout:'result    success\nunits     1,234 of 200,000\nlog       hello\nlab-account vault 18446744073709551615 - owner\n'});
 assert.equal(r.accounts[0].lamports,'18446744073709551615');assert.equal(r.accounts[0].data,'');assert.equal(r.computeUnits,1234);assert.deepEqual(r.logs,['hello']);
});
test('Compares state, normalizes errors, and keeps CU separate',()=>{
 const a={outcome:'rejected',error:'ArithmeticOverflow',logs:[],accounts:[{name:'vault',lamports:'10',data:'ff',owner:'x'}],computeUnits:10};
 const b={...a,error:'InstructionError(0, ArithmeticOverflow)',computeUnits:15};
 assert.equal(compareReports(a,b).match,true);
 assert.equal(compareReports(a,{...b,accounts:[{...a.accounts[0],owner:'y'}]}).match,false);
 assert.equal(compareReports(a,{...b,logs:['different']}).match,false);
});
test('A missing execution report cannot be mistaken for success',()=>assert.throws(()=>parseLean({stdout:'usage: leansol'})));
test('Three-engine comparison exposes a missing account',()=>{
 const account={name:'vault',exists:true,lamports:'0',data:'ff',owner:'program'};
 const common={outcome:'success',error:null,logs:[],computeUnits:10};
 const lean={...common,accounts:[account]},jit={...common,accounts:[account]},litesvm={...common,accounts:[{name:'vault',exists:false,lamports:null,data:null,owner:null}]};
 const result=compareThreeReports(lean,litesvm,jit);
 assert.deepEqual(result.pairs,{leanLite:false,leanJit:true,liteJit:false});
 assert.equal(result.checks.find(check=>check.field==='vault.exists')?.match,false);
});
test('Four execution paths expose eager and lazy divergence',()=>{
 const account={name:'vault',exists:true,lamports:'10',data:'ff',owner:'program'};
 const common={outcome:'success',error:null,logs:[],computeUnits:10,accounts:[account]};
 const result=compareFourReports(common,common,common,{...common,accounts:[{...account,lamports:'9'}]});
 assert.equal(result.pairs.eagerLazy,false);
 assert.equal(result.pairs.leanJit,true);
 assert.equal(result.checks.find(check=>check.field==='vault.lamports')?.lazy,'9');
 assert.equal(result.match,false);
});
