#!/usr/bin/env node
// Bring your own program: check how a compiled Solana program behaves on each tracked runtime
// compared with Agave (LiteSVM), with generic inputs (random instruction data and account sets).
//
//   node watchtower/check-program.mjs path/to/program.so [more.so ...] [--target lean-svm-jit] [--scale 2] [--commit <sha>]
//
// Uses the target's latest upstream commit unless --commit is given. Results are printed and saved
// to watchtower/results/programs/<program>-<target>-<commit>.json.
import {readFile, writeFile, mkdir, access} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {git} from './lib/process.mjs';
import {checkCommit} from './watch.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = name => { const i = args.indexOf(name); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v; };
const targetId = flag('--target'), scale = Number(flag('--scale') || 1), commit = flag('--commit'), output = flag('--output');
const programs = args.map(p => path.resolve(p));
if (!programs.length) { console.error('usage: node watchtower/check-program.mjs program.so [...] [--target id] [--scale n] [--commit sha]'); process.exit(1); }
for (const p of programs) await access(p).catch(() => { console.error(`not found: ${p}`); process.exit(1); });

const config = JSON.parse(await readFile(path.join(here, 'targets.json'), 'utf8'));
const target = targetId ? config.targets.find(t => t.id === targetId) : config.targets[0];
if (!target) { console.error(`unknown target ${targetId}`); process.exit(1); }
const dir = path.join(here, '.work', target.id);
await access(path.join(dir, '.git')).catch(async () => {
  await mkdir(path.dirname(dir), {recursive: true});
  await git(['clone', '--quiet', target.repo, dir], path.dirname(dir));
});
await git(['fetch', '--quiet', 'origin', target.branch], dir);
const sha = await git(['rev-parse', commit || `origin/${target.branch}`], dir);

const record = await checkCommit(target, dir, sha, {scale, suites: ['programs'], programs});
const out = path.join(here, 'results', 'programs');
await mkdir(out, {recursive: true});
const name = path.basename(programs[0], '.so') + (programs.length > 1 ? `-and-${programs.length - 1}` : '');
const file = output ? path.resolve(output) : path.join(out, `${name}-${target.id}-${record.short}.json`);
await mkdir(path.dirname(file), {recursive: true});
await writeFile(file, JSON.stringify({programs, ...record}, null, 1));

const suite = record.suites?.find(s => s.name === 'programs');
if (!suite) { console.log(`\n${record.status}: no result`); console.log(record.log || ''); process.exit(1); }
console.log(`\n${target.name} @ ${record.short} vs ${record.reference}: ${suite.cases} cases, identical eager ${suite.identical.eager}, lazy ${suite.identical.lazy}`);
for (const d of suite.divergences) console.log(`\n  ${d.engine}: ${d.kinds} x${d.count}  (Agave ${d.reference} / target ${d.target})\n  ${d.example.split('\n').slice(0, 6).join('\n  ')}`);
console.log(`\nSaved ${path.relative(process.cwd(), file)}`);
