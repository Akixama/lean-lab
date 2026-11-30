import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {scenario} from '../public/model.mjs';
import {normalizeError} from '../native-report.mjs';

const base = process.env.LEAN_LAB_BASE || 'http://127.0.0.1:4317';
const source = (await readFile(new URL('../public/examples/Vault.lean', import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
async function post(route, value) {
  const response = await fetch(base + route, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(value)});
  const data = await response.json();
  if (!response.ok) throw Error(JSON.stringify(data));
  return data;
}

const build = await post('/api/build', {program:'Vault', source});
assert.ok(build.bytes > 0);
for (const id of ['funds', 'drain']) {
  const report = await post('/api/native-run', {buildId:build.id, source, scenario:scenario('Vault', id)});
  console.log(`${id}: leansol ${report.lean.outcome}/${report.lean.error}; LiteSVM ${report.agave?.outcome}/${report.agave?.error}; compared=${report.comparison?.match}`);
  console.log(`${id} accounts: leansol ${report.lean.accounts.map(account => `${account.name}:${account.lamports}`).join(', ')}; LiteSVM ${report.agave?.accounts.map(account => `${account.name}:${account.exists ? account.lamports : 'absent'}`).join(', ')}`);
  console.log(`${id} JIT: ${report.jit?.outcome}/${report.jit?.error}; ${report.jit?.accounts.map(account => `${account.name}:${account.exists ? account.lamports : 'absent'}`).join(', ')}; error=${report.jitError}`);
  assert.ok(report.agave, report.comparisonError || 'LiteSVM report missing');
  assert.ok(report.jit, report.jitError || 'Lean JIT report missing');
  assert.ok(report.jitLazy, report.jitLazyError || 'Lean JIT lazy report missing');
  assert.ok(report.threeWay);
  assert.ok(report.fourWay);
  for (const engine of [report.lean, report.agave]) {
    assert.equal(engine.outcome, id === 'drain' ? 'success' : 'rejected', `${id}: ${engine.engine} outcome`);
    assert.equal(normalizeError(engine.error), id === 'drain' ? null : 'InsufficientFunds', `${id}: ${engine.engine} error`);
    assert.equal(engine.accounts.find(account => account.name === 'destination')?.lamports, id === 'drain' ? '12000000' : '2000000', `${id}: ${engine.engine} destination`);
  }
  assert.equal(report.lean.accounts.find(account => account.name === 'vault')?.lamports, id === 'drain' ? '0' : '10000000');
  assert.equal(report.jit.outcome, id === 'drain' ? 'success' : 'rejected');
  assert.equal(report.jit.accounts.find(account => account.name === 'vault')?.lamports, id === 'drain' ? '0' : '10000000');
  assert.equal(report.jit.accounts.find(account => account.name === 'destination')?.lamports, id === 'drain' ? '12000000' : '2000000');
  assert.equal(report.jitLazy.outcome, report.jit.outcome);
  assert.equal(report.jitLazy.error, report.jit.error);
  assert.deepEqual(report.jitLazy.accounts, report.jit.accounts);
  assert.equal(report.fourWay.pairs.eagerLazy,true);
  if (id === 'drain') {
    assert.equal(report.agave.accounts.find(account => account.name === 'vault')?.exists, false);
    assert.equal(report.comparison?.match, false, 'The account lifecycle difference must be visible');
    assert.deepEqual(report.threeWay.pairs,{leanLite:false,leanJit:true,liteJit:false});
  } else {
    assert.equal(report.agave.accounts.find(account => account.name === 'vault')?.lamports, '10000000');
    assert.equal(report.comparison?.match, true, 'Rejected transfer must preserve the compared state');
    assert.equal(report.threeWay.pairs.leanLite,true);
    assert.equal(report.threeWay.pairs.leanJit,false,'The raw JIT error is currently distinct');
  }
}
