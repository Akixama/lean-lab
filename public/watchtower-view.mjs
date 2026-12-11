// Watchtower view: runtime conformance per commit, from watchtower/results (written by watch.mjs).
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
let root = null, hosted = false, index = null, selected = null, detail = null;
let programFile = null, programMode = 'quick', programStatus = {phase: 'idle'}, programTimer = null;
let replayFixture = null, replayStatus = {phase: 'idle'}, replayTimer = null;

const SEVERITY = [
  ['behavior', 'Behavior', d => /outcome|state/.test(d.kinds)],
  ['error', 'Error code', d => /error/.test(d.kinds)],
  ['logs', 'Logs', d => /logs/.test(d.kinds)],
  ['compute', 'Compute units', d => /compute/.test(d.kinds)],
];
const severity = d => SEVERITY.find(([, , test]) => test(d))[0];
const pct = (n, d) => d ? Math.round(1000 * n / d) / 10 : 0;
// Engines differ per target (eager and lazy for lean-svm-jit, leansol for Lean Client); score the worst.
const worst = identical => { const v = Object.values(identical || {}); return v.length ? Math.min(...v) : 0; };
const findingsFor = result => (result?.suites || []).flatMap(s => s.divergences.map(d => [s.name, d]))
  .sort((a, b) => SEVERITY.findIndex(x => x[0] === severity(a[1])) - SEVERITY.findIndex(x => x[0] === severity(b[1])) || b[1].count - a[1].count);

// Security lens: what a divergence would mean on a chain running the target, not Agave. Kept in step with
// watchtower/lib/compare.mjs (classify). The dangerous classes let a crafted transaction misbehave or
// split a chain; the rest are liveness or cosmetic.
const CRASHED = /RuntimeCrashed|\bpanic|out of memory|\baborted\b/i, NOT_RUN = /no result|no output|^gap|ModelGap|WireRejected/i;
function secClass(d) {
  const refOk = String(d.reference).startsWith('ok'), tgtOk = String(d.target).startsWith('ok'), k = d.kinds || '';
  if (CRASHED.test(d.target)) return {cls: 'crash', sev: 1, name: 'DoS', title: 'Target aborts on a transaction Agave runs'};
  if (NOT_RUN.test(d.target) || NOT_RUN.test(d.reference)) return {cls: 'not-run', sev: 4, name: 'skipped', title: 'Not given to the runtime'};
  if (!refOk && tgtOk) return {cls: 'commits-rejected', sev: 0, name: 'critical', title: 'Target commits a transaction Agave rejects'};
  if (refOk && tgtOk && /state/.test(k)) return {cls: 'state-divergence', sev: 0, name: 'critical', title: 'Runtimes commit different state (consensus split)'};
  if (refOk && !tgtOk) return {cls: 'rejects-accepted', sev: 2, name: 'liveness', title: 'Target rejects a transaction Agave accepts'};
  if (!refOk && !tgtOk && /outcome|error/.test(k)) return {cls: 'wrong-error', sev: 3, name: 'tooling', title: 'Both reject, different error'};
  return {cls: 'cosmetic', sev: 4, name: 'cosmetic', title: 'Same outcome and state; logs or compute differ'};
}
const isCritical = c => c === 'commits-rejected' || c === 'state-divergence';
const criticalCases = result => (result?.suites || []).flatMap(s => s.divergences).filter(d => isCritical(secClass(d).cls)).reduce((n, d) => n + d.count, 0);
const rerunCommand = (target, sha) => `node watchtower/watch.mjs --target ${target} --commit ${sha}`;

export function caseReport(result, suite, finding) {
  const command = rerunCommand(result.target, result.sha);
  return `# Lean Lab runtime case\n\nRuntime: ${result.target}\nCommit: ${result.sha}\nChecked: ${result.checkedAt || result.date || 'unknown'}\nSuite: ${suite}\nEngine: ${finding.engine}\nDifference: ${finding.kinds}\nOccurrences: ${finding.count}\nAgave: ${finding.reference}\nTarget: ${finding.target}\n\n## First recorded case\n\n${finding.example}\n\n## Rerun the commit suite locally\n\n${command}\n\nThis reruns the suite containing the case, not only this instruction. Mainnet-derived cases use Watchtower's recorded fixture and stand-in signers; this is not a historical transaction replay.\n`;
}

function caseURL(index) {
  const url = new URL(location.href);
  url.searchParams.set('wt_target', selected.target);
  url.searchParams.set('wt_commit', selected.sha);
  url.searchParams.set('wt_case', String(index));
  url.hash = 'watchtower';
  return url.href;
}

function downloadText(name, body, type = 'text/markdown;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([body], {type}));
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function caseAction(button) {
  const item = findingsFor(detail)[Number(button.dataset.case)];
  if (!item || !selected) return;
  const [suite, finding] = item;
  const action = button.dataset.caseAction;
  if (action === 'download') {
    downloadText(`lean-lab-${selected.target}-${detail.short}-${button.dataset.case}.md`, caseReport(detail, suite, finding));
    return;
  }
  const value = action === 'command' ? rerunCommand(selected.target, selected.sha) : caseURL(button.dataset.case);
  try {
    await navigator.clipboard.writeText(value);
    button.textContent = action === 'command' ? 'Command copied' : 'Link copied';
    setTimeout(() => { button.textContent = action === 'command' ? 'Copy rerun command' : 'Copy case link'; }, 1800);
  } catch {
    window.prompt('Copy this text', value);
  }
}

async function load(route) {
  const url = hosted ? route.replace('/api/watchtower', 'watchtower') + '.json' : route;
  const r = await fetch(hosted && route === '/api/watchtower' ? 'watchtower/index.json' : url);
  if (!r.ok) throw Error('Not available');
  return r.json();
}

function scoreBar(c) {
  const ok = pct(worst(c.identical), c.cases);
  return `<span class="wt-bar" title="${ok}% identical"><i style="width:${ok}%"></i></span>`;
}

function programPanelHTML() {
  return `<section class="wt-program"><div><small>Bring your own program</small><h3>Check a compiled Solana program</h3>
    <p>Choose an sBPF .so. Lean Lab runs generated instruction and account cases through Agave and both JIT modes, then shows where they differ.</p></div>
    ${hosted ? '<p class="wt-program-local">Native checking runs in the local edition. Clone Lean Lab and run <code>node watchtower/check-program.mjs path/to/program.so</code>.</p>' :
    `<div class="wt-program-form"><label class="wt-file">Program .so<input id="wt-program-file" type="file" accept=".so,application/octet-stream"></label>
      <label>Coverage<select id="wt-program-mode"><option value="quick" ${programMode==='quick'?'selected':''}>Quick · 150 cases</option><option value="full" ${programMode==='full'?'selected':''}>Full · 750 cases</option></select></label>
      <button id="wt-program-run" type="button" ${programStatus.phase==='running'||programStatus.phase==='uploading'?'disabled':''}>Check program ↗</button></div>`}
    <div class="wt-program-status" aria-live="polite"></div></section>`;
}

function replayPanelHTML() {
  return `<section class="wt-program wt-replay"><div><small>Transaction replay</small><h3>Run one case across three runtimes</h3>
    <p>Import an instruction with its account snapshot and optional program binaries. Lean Lab replaces signer keys, signs a fresh transaction, and compares the same case against the Agave based reference.</p></div>
    ${hosted ? '<p class="wt-program-local">Replay needs the local toolchain. Run <code>node watchtower/replay.mjs watchtower/fixtures/system-transfer.json</code> locally.</p>' :
    `<div class="wt-program-form"><label class="wt-file">Fixture .json<input id="wt-replay-file" type="file" accept=".json,application/json"></label>
      <button type="button" id="wt-replay-example">Load example</button><button type="button" id="wt-replay-run" ${replayStatus.phase==='running'?'disabled':''}>Replay transaction ↗</button></div>`}
    <div class="wt-replay-status" aria-live="polite"></div></section>`;
}

function updateReplayStatus() {
  const box=root?.querySelector('.wt-replay-status');if(!box||hosted)return;
  if(replayStatus.phase==='idle'){box.textContent=replayFixture?`Ready: ${replayFixture.label}`:'Load the example or choose a fixture JSON.';return;}
  if(replayStatus.phase==='running'){box.textContent=`Running · ${replayStatus.message||'comparing runtimes'}`;return;}
  if(replayStatus.phase==='failed'){box.textContent=`Replay failed: ${replayStatus.error||'Unknown error'}`;return;}
  const report=replayStatus.result;
  if(!report){box.textContent='Replay ended without a result.';return;}
  const rows=report.results.map(r=>{const s=r.suites?.find(s=>s.name==='replay');return `<li><strong>${esc(r.target)}</strong><span>${esc(Object.entries(s?.identical||{}).map(([e,n])=>`${e} ${n}/${s.cases}`).join(' · '))} · ${s?.divergences.length||0} differences</span></li>`;}).join('');
  box.innerHTML=`<strong>${esc(report.fixture.label)} · replayed</strong><ul>${rows}</ul>
    ${report.baseline?`<p>${report.baseline.passed?'Regression check passed':'New differences: '+esc(report.baseline.newDifferences.join(', '))}</p>`:''}
    <div class="wt-replay-actions"><button type="button" id="wt-replay-report">Download report ↓</button><button type="button" id="wt-replay-regression">Download regression test ↓</button></div>
    <p class="wt-replay-note">Signer keys were replaced; this replays the instruction against the imported account state. It is not the original mainnet signature or historical state.</p>`;
  box.querySelector('#wt-replay-report').onclick=()=>downloadText('lean-lab-replay-report.json',JSON.stringify(report,null,2),'application/json');
  box.querySelector('#wt-replay-regression').onclick=()=>downloadText('lean-lab-regression.json',JSON.stringify({...replayFixture,baseline:report.signatures},null,2),'application/json');
}

async function pollReplay() {
  try {const r=await fetch('/api/replay');if(!r.ok)throw Error('Unable to read replay status');replayStatus=await r.json();if(replayStatus.fixture)replayFixture=replayStatus.fixture;updateReplayStatus();
    if(replayStatus.phase==='running'&&!replayTimer)replayTimer=setInterval(pollReplay,2500);
    if(['done','failed'].includes(replayStatus.phase)){clearInterval(replayTimer);replayTimer=null;const button=root?.querySelector('#wt-replay-run');if(button)button.disabled=false;}
  }catch(e){replayStatus={phase:'failed',error:e.message};updateReplayStatus();clearInterval(replayTimer);replayTimer=null;}
}

async function runReplay() {
  if(!replayFixture){replayStatus={phase:'failed',error:'Choose a fixture or load the example.'};updateReplayStatus();return;}
  replayStatus={phase:'running',message:'Preparing transaction fixture'};updateReplayStatus();
  const button=root.querySelector('#wt-replay-run');button.disabled=true;
  try {const r=await fetch('/api/replay',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(replayFixture)});
    const data=await r.json();if(!r.ok)throw Error(data.error||'Replay could not start');
    replayStatus={phase:'running',message:'Checking runtimes'};updateReplayStatus();if(replayTimer)clearInterval(replayTimer);replayTimer=setInterval(pollReplay,2500);pollReplay();
  }catch(e){replayStatus={phase:'failed',error:e.message};button.disabled=false;updateReplayStatus();}
}

function updateProgramStatus() {
  const box=root?.querySelector('.wt-program-status');if(!box||hosted)return;
  if(programStatus.phase==='idle'){box.textContent=programFile?`Ready: ${programFile.name} (${(programFile.size/1024).toFixed(1)} KB)`:'Choose a compiled .so to start.';return;}
  if(programStatus.phase==='uploading'){box.textContent='Uploading program to this local server…';return;}
  if(programStatus.phase==='running'){box.textContent=`Checking ${programFile?.name||'program'} · ${programStatus.message||'running cases'}`;return;}
  if(programStatus.phase==='failed'){box.textContent=`Check failed: ${programStatus.error||'Unknown error'}`;return;}
  const suite=programStatus.result?.suites?.find(s=>s.name==='programs');
  if(!suite){box.textContent='The check ended without a program result.';return;}
  const engines=Object.entries(suite.identical||{}).map(([name,n])=>`${name}: ${n}/${suite.cases} identical`).join(' · ');
  box.innerHTML=`<strong>${esc(programFile?.name||'Program')} checked</strong><span>${esc(engines)} · ${suite.divergences.length} finding groups</span>
    <button type="button" id="wt-program-export">Download results ↓</button>
    ${suite.divergences.slice(0,3).map(d=>`<p>${esc(d.engine)} · ${esc(d.kinds)} · Agave ${esc(d.reference)} / target ${esc(d.target)}</p>`).join('')}`;
  box.querySelector('#wt-program-export').onclick=()=>downloadText(`lean-lab-program-check-${programStatus.result.short}.json`,JSON.stringify(programStatus.result,null,2),'application/json');
}

async function pollProgram() {
  try {const r=await fetch('/api/program-check');if(!r.ok)throw Error('Unable to read check status');programStatus=await r.json();updateProgramStatus();
    if(programStatus.phase==='running'&&!programTimer)programTimer=setInterval(pollProgram,2500);
    if(['done','failed'].includes(programStatus.phase)){clearInterval(programTimer);programTimer=null;const button=root?.querySelector('#wt-program-run');if(button)button.disabled=false;}
  }catch(e){programStatus={phase:'failed',error:e.message};updateProgramStatus();clearInterval(programTimer);programTimer=null;}
}

async function runProgram() {
  if(!programFile){programStatus={phase:'failed',error:'Choose a .so file first.'};updateProgramStatus();return;}
  if(programFile.size>4_000_000){programStatus={phase:'failed',error:'Program exceeds the 4 MB limit.'};updateProgramStatus();return;}
  programStatus={phase:'uploading'};updateProgramStatus();
  const button=root.querySelector('#wt-program-run');button.disabled=true;
  try {const r=await fetch(`/api/program-check?mode=${programMode}`,{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:await programFile.arrayBuffer()});
    const data=await r.json();if(!r.ok)throw Error(data.error||'Program check could not start');
    programStatus={phase:'running',message:'Starting runtime comparison'};updateProgramStatus();
    if(programTimer)clearInterval(programTimer);programTimer=setInterval(pollProgram,2500);pollProgram();
  }catch(e){programStatus={phase:'failed',error:e.message};button.disabled=false;updateProgramStatus();}
}

function commitRow(t, c) {
  const active = selected && selected.sha === c.sha;
  const state = c.status !== 'ok' ? c.status : c.behavior ? `${c.behavior} behavior` : 'conformant';
  return `<button class="wt-commit ${active ? 'active' : ''}" data-sha="${esc(c.sha)}" data-target="${esc(t.id)}">
    <code>${esc(c.short)}</code><span class="wt-msg">${esc(c.message)}</span>
    ${c.cases ? scoreBar(c) : ''}<span class="wt-state ${c.status !== 'ok' ? 'bad' : c.behavior ? 'warn' : 'good'}">${esc(state)}</span>
    <small>${esc((c.date || '').slice(0, 16).replace('T', ' '))}</small></button>`;
}

function findingHTML(suite, d, index) {
  const sev = severity(d);
  const sc = secClass(d);
  return `<details class="wt-finding ${sev}${isCritical(sc.cls) ? ' wt-critical' : ''}" id="wt-case-${index}"><summary><span class="wt-sev">${esc(SEVERITY.find(s => s[0] === sev)[1])}</span>
    <span class="wt-secbadge sec-${sc.cls}" title="${esc(sc.title)}">${esc(sc.name)}</span>
    <strong>${esc(suite)}</strong> · ${esc(d.engine)} · ${esc(d.kinds.replaceAll('+', ', '))}
    <span class="wt-pair"><b>Agave</b> ${esc(d.reference)} <b>target</b> ${esc(d.target)}</span><span class="wt-count">${d.count}</span></summary>
    <div class="wt-case-actions"><span>Case Desk · ${esc(d.count)} occurrence${d.count === 1 ? '' : 's'}</span>
      <button type="button" data-case-action="command" data-case="${index}">Copy rerun command</button>
      <button type="button" data-case-action="download" data-case="${index}">Download report ↓</button>
      <button type="button" data-case-action="link" data-case="${index}">Copy case link</button></div>
    <pre>${esc(d.example)}</pre></details>`;
}

function detailHTML() {
  if (!detail) return '<div class="empty-state"><p>Select a commit.</p></div>';
  if (detail.status !== 'ok' || !detail.suites) {
    return `<div class="wt-detail"><h3>${esc(detail.short)} · ${esc(detail.status)}</h3><pre class="wt-log">${esc(detail.log || 'No result.')}</pre></div>`;
  }
  const engines = detail.engines || Object.keys(detail.suites[0]?.identical || {});
  const findings = findingsFor(detail);
  // Security lens: tally each divergence group by what it would mean on a chain running this runtime.
  const tally = {};
  for (const [, d] of findings) { const c = secClass(d).cls; tally[c] = (tally[c] || 0) + d.count; }
  const crit = (tally['commits-rejected'] || 0) + (tally['state-divergence'] || 0);
  const sec = [
    ['commits-rejected', 'commits a tx Agave rejects'], ['state-divergence', 'different committed state'],
    ['crash', 'runtime aborts (DoS)'], ['rejects-accepted', 'rejects a tx Agave accepts (liveness)'],
  ].filter(([c]) => tally[c]).map(([c, label]) => `<span class="sec-${c}">${tally[c]} ${esc(label)}</span>`).join(' · ');
  const secBanner = findings.length ? `<div class="wt-security ${crit ? 'has-critical' : 'clean'}">
    <div><strong>Security lens</strong><small>what each divergence would mean on a chain running this runtime, not Agave</small></div>
    <div class="wt-security-tally">${crit ? `<b>${crit} critical</b>` : '<b>0 critical</b>'}${sec ? ' · ' + sec : ''}</div></div>` : '';
  return `<div class="wt-detail">
    <div class="wt-detail-head"><div><div class="eyebrow">${esc(detail.target)} · ${esc(detail.short)}</div><h3>${esc(detail.message)}</h3>
    <p>${esc(detail.author)} · ${esc((detail.date || '').slice(0, 10))} · checked in ${esc(detail.seconds)} s against ${esc(detail.reference)}</p></div></div>
    ${secBanner}
    <table class="wt-suites"><thead><tr><th>Suite</th><th>Cases</th>${engines.map(e => `<th>Identical (${esc(e)})</th>`).join('')}<th>Finding groups</th></tr></thead><tbody>
    ${detail.suites.map(s => `<tr title="${esc(s.about)}"><td><strong>${esc(s.name)}</strong><small>${esc(s.about)}</small></td><td>${s.cases}${s.skipped ? `<small>${s.skipped} skipped</small>` : ''}</td>
      ${engines.map(e => `<td>${s.identical[e] ?? 0} <span class="wt-pct">${pct(s.identical[e] ?? 0, s.cases)}%</span></td>`).join('')}
      <td>${s.divergences.length}</td></tr>`).join('')}</tbody></table>
    <h4>Divergences <span>${findings.length} groups, each with its first reproducer</span></h4>
    ${findings.length ? findings.map(([suite, d], i) => findingHTML(suite, d, i)).join('') : '<p class="wt-clean">Every case identical to Agave: outcome, error, every account byte, logs and compute units.</p>'}
  </div>`;
}

const latestScore = t => { const c = t.commits[0]; return c?.cases ? worst(c.identical) / c.cases : -1; };

function render() {
  // ranked by the latest commit's score
  const targets = [...(index?.targets || [])].sort((a, b) => latestScore(b) - latestScore(a));
  const ref = index?.reference || {};
  const synced = ref.mainnetSlot ? `<p class="wt-sync">Mainnet features as of slot ${Number(ref.mainnetSlot).toLocaleString()}${ref.addedFeatures?.length ? ` · ${ref.addedFeatures.length} newer than LiteSVM turned on` : ''}</p>` : '';
  root.innerHTML = `
  <div class="wt-top">
    <div class="wt-ref"><span class="wt-dot"></span><div><small>Reference</small><strong>${esc(ref.name || 'LiteSVM')}</strong><p>${esc(ref.about || '')}</p>${synced}</div></div>
    ${targets.map((t, rank) => { const c = t.commits[0]; return `<div class="wt-target"><div><small>#${rank + 1} · Tracked runtime</small><strong>${esc(t.name)}</strong><p>${esc(t.about)}</p>
      <a href="${esc(t.repo.replace(/\.git$/, ''))}" target="_blank" rel="noreferrer">${esc(t.repo.replace('https://github.com/', '').replace(/\.git$/, ''))} ↗</a></div>
      ${c && c.cases ? `<div class="wt-score"><b>${pct(worst(c.identical), c.cases)}%</b><span>identical at ${esc(c.short)}</span>${c.critical ? `<span class="wt-crit-chip" title="divergences where this runtime commits a transaction Agave rejects, or two runtimes commit different state">${c.critical} security-critical</span>` : '<span class="wt-crit-chip clean">no critical divergences</span>'}</span></div>` : ''}</div>`; }).join('')}
  </div>
  ${programPanelHTML()}
  ${replayPanelHTML()}
  ${targets.length ? `<div class="wt-grid">
    <section class="wt-timeline"><h4>Commits <span>${hosted ? 'snapshot' : 'newest first'}</span></h4>${targets.map(t => t.commits.map(c => commitRow(t, c)).join('')).join('')}</section>
    <section>${detailHTML()}</section></div>`
    : `<div class="empty-state"><div class="empty-symbol">◎</div><h3>No commits checked yet</h3><p>Run <code>node watchtower/watch.mjs</code> to check the latest commit of every tracked runtime.</p></div>`}`;
  root.querySelectorAll('.wt-commit').forEach(b => b.onclick = () => open(b.dataset.target, b.dataset.sha));
  root.querySelectorAll('[data-case-action]').forEach(b => b.onclick = () => caseAction(b));
  const file=root.querySelector('#wt-program-file');if(file)file.onchange=()=>{programFile=file.files?.[0]||null;programStatus={phase:'idle'};updateProgramStatus();};
  const mode=root.querySelector('#wt-program-mode');if(mode)mode.onchange=()=>{programMode=mode.value;};
  const run=root.querySelector('#wt-program-run');if(run)run.onclick=runProgram;
  const replayFile=root.querySelector('#wt-replay-file');if(replayFile)replayFile.onchange=async()=>{try{replayFixture=JSON.parse(await replayFile.files[0].text());replayStatus={phase:'idle'};}catch(e){replayStatus={phase:'failed',error:'Choose a valid fixture JSON.'};}updateReplayStatus();};
  const example=root.querySelector('#wt-replay-example');if(example)example.onclick=async()=>{try{const r=await fetch('/api/replay/example');if(!r.ok)throw Error('Example unavailable');replayFixture=await r.json();replayStatus={phase:'idle'};}catch(e){replayStatus={phase:'failed',error:e.message};}updateReplayStatus();};
  const replayRun=root.querySelector('#wt-replay-run');if(replayRun)replayRun.onclick=runReplay;
  updateProgramStatus();
  updateReplayStatus();
}

async function open(target, sha) {
  selected = {target, sha};
  detail = null;
  render();
  try { detail = await load(`/api/watchtower/${target}/${sha}`); } catch { detail = {status: 'missing', short: sha.slice(0, 7), log: 'Result file not found.'}; }
  render();
  const params = new URLSearchParams(location.search);
  const i = Number(params.get('wt_case'));
  if (params.get('wt_target') === target && params.get('wt_commit') === sha && Number.isInteger(i) && i >= 0) {
    const caseEl = root.querySelector(`#wt-case-${i}`);
    if (caseEl) { caseEl.open = true; caseEl.scrollIntoView({block: 'nearest'}); }
  }
}

export async function renderWatchtower(el, isHosted) {
  root = el; hosted = isHosted;
  try { index = await load('/api/watchtower'); } catch { index = {targets: []}; }
  render();
  const top = [...index.targets].sort((a, b) => latestScore(b) - latestScore(a))[0];
  const params = new URLSearchParams(location.search);
  const linked = index.targets.find(t => t.id === params.get('wt_target'));
  const linkedCommit = linked?.commits.find(c => c.sha === params.get('wt_commit'));
  if (linkedCommit) open(linked.id, linkedCommit.sha);
  else if (top?.commits[0] && !selected) open(top.id, top.commits[0].sha);
  if (!hosted) pollProgram();
  if (!hosted) pollReplay();
}
