// Usage: node fuzz.mjs [Counter|Vault] [cases=200] [seed]
// Builds the bundled program on the running local server, runs a differential fuzz campaign
// (Lean spec, leansol, LiteSVM, lean-svm-jit eager + lazy) and prints each distinct finding.
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const base = process.env.LEAN_LAB_BASE || 'http://127.0.0.1:4317';
const [program = 'Vault', cases = '200', seed] = process.argv.slice(2);
async function call(route, value) {
  const r = await fetch(base + route, value ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(value)} : {});
  const data = await r.json();
  if (!r.ok) throw Error(data.error || JSON.stringify(data));
  return data;
}

// LEAN_LAB_EXAMPLES points at another lean-svm checkout's Examples/ when fuzzing that revision.
const examples = process.env.LEAN_LAB_EXAMPLES
  ? pathToFileURL(process.env.LEAN_LAB_EXAMPLES.replace(/[\\/]?$/, '/'))
  : new URL('./public/examples/', import.meta.url);
const source = (await readFile(new URL(`${program}.lean`, examples), 'utf8')).replaceAll('\r\n', '\n');
const build = await call('/api/build', {program, source});
console.log(`${program}: ${build.bytes}-byte binary ${build.binaryHash.slice(0, 16)}`);
const started = await call('/api/fuzz/start', {buildId: build.id, source, cases: Number(cases), seed: seed && Number(seed)});
console.log(`Fuzzing ${started.cases} cases, seed ${started.seed}`);

let s;
for (;;) {
  await new Promise(r => setTimeout(r, 3000));
  s = await call('/api/fuzz/status');
  process.stdout.write(`\r${s.phase.padEnd(10)} ${s.done}/${s.total}  findings ${s.findings.length} (${s.findings.filter(f => !f.known).length} new)   `);
  if (s.phase === 'failed') throw Error(s.error);
  if (s.phase === 'done' && s.saved) break;
}
console.log(`\n\n${s.done} cases. ${s.agreeing} with no unexplained difference. LiteSVM outcomes: ${JSON.stringify(s.outcomes)}\nEngine reports: ${JSON.stringify(s.coverage)}  Harness errors: ${s.harnessErrors.length}`);
for (const h of s.harnessErrors.slice(0, 3)) console.log(`  harness error: ${h.error.split('\n')[0]}  case ${JSON.stringify(h.case)}`);
for (const f of s.findings) {
  console.log(`\n${f.known ? 'KNOWN' : 'NEW  '} x${f.count}  ${f.signature}`);
  if (f.label) console.log(`       ${f.label}${f.ref ? ' ' + f.ref : ''}`);
  console.log(`       outcomes: ${JSON.stringify(f.outcomes)}`);
  if (!f.known) console.log(`       minimal case: ${JSON.stringify(f.example)}`);
}
console.log(`\nSaved ${s.saved}`);
