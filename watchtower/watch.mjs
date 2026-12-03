#!/usr/bin/env node
// Lean Lab Watchtower: checks each new commit of every tracked runtime against the reference.
//
//   node watchtower/watch.mjs                      check new commits once (the latest only, the first time)
//   node watchtower/watch.mjs --last 5             also check up to 5 recent commits not yet checked
//   node watchtower/watch.mjs --commit <sha>       check one commit
//   node watchtower/watch.mjs --interval 15        keep watching, polling every 15 minutes
//   --target <id>   --scale <n>   --suites sbpf,system,...
//
// Results: watchtower/results/<target>/<sha>.json and watchtower/results/index.json.
import {readFile, writeFile, mkdir, access, readdir} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {git} from './lib/process.mjs';
import {summarize} from './lib/summary.mjs';
import {mainnetFeatures} from './lib/reference.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const resultsDir = path.join(here, 'results');
const workDir = path.join(here, '.work');

function options(argv) {
  const o = {last: 1, scale: 1, interval: 0};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = argv[i + 1];
    if (a === '--last') { o.last = Number(v); i++; }
    else if (a === '--commit') { o.commit = v; i++; }
    else if (a === '--interval') { o.interval = Number(v); i++; }
    else if (a === '--target') { o.target = v; i++; }
    else if (a === '--scale') { o.scale = Number(v); i++; }
    else if (a === '--suites') { o.suites = v.split(','); i++; }
    else throw Error(`Unknown option ${a}`);
  }
  return o;
}

const exists = p => access(p).then(() => true, () => false);
const readJson = async (p, fallback) => { try { return JSON.parse(await readFile(p, 'utf8')); } catch { return fallback; } };

/** Every .so under watchtower/corpus: checked on each commit in the `programs` suite. */
async function corpusPrograms() {
  const dir = path.join(here, 'corpus');
  try { return (await readdir(dir, {recursive: true})).filter(f => f.endsWith('.so')).sort().map(f => path.join(dir, f)); } catch { return []; }
}

async function checkout(target) {
  const dir = path.join(workDir, target.id);
  if (!await exists(path.join(dir, '.git'))) {
    await mkdir(workDir, {recursive: true});
    await git(['clone', '--quiet', target.repo, dir], workDir);
  }
  await git(['fetch', '--quiet', 'origin', target.branch], dir);
  return dir;
}

async function commitInfo(dir, sha) {
  const [full, date, author, ...subject] = (await git(['log', '-1', '--format=%H%n%cI%n%an%n%s', sha], dir)).split('\n');
  return {sha: full, short: full.slice(0, 7), date, author, message: subject.join(' ')};
}

/** Check one commit and store its result. */
export async function checkCommit(target, dir, sha, {scale = 1, suites, programs = [], log = console.log} = {}) {
  const {runConformance} = await import(`./adapters/${target.adapter}/index.mjs`);
  const info = await commitInfo(dir, sha);
  await git(['checkout', '--quiet', '--force', info.sha], dir);
  const out = path.join(workDir, `${target.id}-${info.short}.json`);
  log(`[${target.id}] ${info.short} ${info.message.slice(0, 70)}`);
  const started = Date.now();
  const result = await runConformance({target, checkout: dir, targetDir: process.env.WATCHTOWER_CARGO_TARGET || path.join(workDir, `target-${target.id}`), out, scale, suites, programs,
    log: line => { if (/^\s*(Compiling lean-svm-jit|Finished|Running|error(\[|:))|identical |replayed|exporting|building/.test(line)) log('  ' + line.trim()); }});
  const record = {target: target.id, ...info, checkedAt: new Date().toISOString(), seconds: Math.round((Date.now() - started) / 1000), scale};
  const report = await readJson(out, null);
  if (result.code === 0 && report) Object.assign(record, {status: 'ok'}, report);
  else if (report) Object.assign(record, {status: 'divergent'}, report);
  else Object.assign(record, {status: /error(\[E\d+\])?:/.test(result.output) && !/test result/.test(result.output) ? 'build-failed' : 'error', log: result.output.slice(-6000)});
  return record;
}

async function save(target, record) {
  const dir = path.join(resultsDir, target.id);
  await mkdir(dir, {recursive: true});
  await writeFile(path.join(dir, `${record.sha}.json`), JSON.stringify(record, null, 1));
  const config = await readJson(path.join(here, 'targets.json'), {});
  const index = await readJson(path.join(resultsDir, 'index.json'), {targets: []});
  const features = await mainnetFeatures();
  index.reference = {...config.reference, ...(features ? {mainnetSlot: features.slot, addedFeatures: features.missing.map(f => f.name)} : {})};
  let entry = index.targets.find(t => t.id === target.id);
  if (!entry) { entry = {id: target.id, commits: []}; index.targets.push(entry); }
  Object.assign(entry, {name: target.name, about: target.about, repo: target.repo, branch: target.branch});
  entry.commits = [summarize(record), ...entry.commits.filter(c => c.sha !== record.sha)]
    .sort((a, b) => b.date.localeCompare(a.date)).slice(0, 500);
  index.updatedAt = new Date().toISOString();
  await writeFile(path.join(resultsDir, 'index.json'), JSON.stringify(index, null, 1));
}

async function pass(o) {
  const config = await readJson(path.join(here, 'targets.json'), null);
  if (!config) throw Error('watchtower/targets.json is missing');
  for (const target of config.targets.filter(t => !o.target || t.id === o.target)) {
    const dir = await checkout(target);
    const index = await readJson(path.join(resultsDir, 'index.json'), {targets: []});
    const checked = new Set((index.targets.find(t => t.id === target.id)?.commits || []).map(c => c.sha));
    const shas = o.commit ? [await git(['rev-parse', o.commit], dir)]
      : (await git(['rev-list', `--max-count=${Math.max(o.last, 1)}`, `origin/${target.branch}`], dir)).split('\n').filter(s => s && !checked.has(s)).reverse();
    if (!shas.length) console.log(`[${target.id}] up to date`);
    for (const sha of shas) {
      const record = await checkCommit(target, dir, sha, {...o, programs: o.programs || await corpusPrograms()});
      await save(target, record);
      const s = summarize(record);
      console.log(`[${target.id}] ${s.short}: ${s.status}${s.cases ? `, ${s.cases} cases, identical ${Object.entries(s.identical).map(([e, n]) => `${e} ${n}`).join(', ')}, ${s.findings} finding groups` : ''}`);
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const o = options(process.argv.slice(2));
  do {
    try { await pass(o); } catch (e) { console.error(e.message); if (!o.interval) process.exit(1); }
    if (o.interval) { console.log(`next check in ${o.interval} min`); await new Promise(r => setTimeout(r, o.interval * 60_000)); }
  } while (o.interval);
}
