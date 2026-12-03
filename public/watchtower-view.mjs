// Watchtower view: runtime conformance per commit, from watchtower/results (written by watch.mjs).
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
let root = null, hosted = false, index = null, selected = null, detail = null;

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

function commitRow(t, c) {
  const active = selected && selected.sha === c.sha;
  const state = c.status !== 'ok' ? c.status : c.behavior ? `${c.behavior} behavior` : 'conformant';
  return `<button class="wt-commit ${active ? 'active' : ''}" data-sha="${esc(c.sha)}" data-target="${esc(t.id)}">
    <code>${esc(c.short)}</code><span class="wt-msg">${esc(c.message)}</span>
    ${c.cases ? scoreBar(c) : ''}<span class="wt-state ${c.status !== 'ok' ? 'bad' : c.behavior ? 'warn' : 'good'}">${esc(state)}</span>
    <small>${esc((c.date || '').slice(0, 16).replace('T', ' '))}</small></button>`;
}

function findingHTML(suite, d) {
  const sev = severity(d);
  return `<details class="wt-finding ${sev}"><summary><span class="wt-sev">${esc(SEVERITY.find(s => s[0] === sev)[1])}</span>
    <strong>${esc(suite)}</strong> · ${esc(d.engine)} · ${esc(d.kinds.replaceAll('+', ', '))}
    <span class="wt-pair"><b>Agave</b> ${esc(d.reference)} <b>target</b> ${esc(d.target)}</span><span class="wt-count">${d.count}</span></summary>
    <pre>${esc(d.example)}</pre></details>`;
}

function detailHTML() {
  if (!detail) return '<div class="empty-state"><p>Select a commit.</p></div>';
  if (detail.status !== 'ok' || !detail.suites) {
    return `<div class="wt-detail"><h3>${esc(detail.short)} · ${esc(detail.status)}</h3><pre class="wt-log">${esc(detail.log || 'No result.')}</pre></div>`;
  }
  const engines = detail.engines || Object.keys(detail.suites[0]?.identical || {});
  const findings = detail.suites.flatMap(s => s.divergences.map(d => [s.name, d]))
    .sort((a, b) => SEVERITY.findIndex(x => x[0] === severity(a[1])) - SEVERITY.findIndex(x => x[0] === severity(b[1])) || b[1].count - a[1].count);
  return `<div class="wt-detail">
    <div class="wt-detail-head"><div><div class="eyebrow">${esc(detail.target)} · ${esc(detail.short)}</div><h3>${esc(detail.message)}</h3>
    <p>${esc(detail.author)} · ${esc((detail.date || '').slice(0, 10))} · checked in ${esc(detail.seconds)} s against ${esc(detail.reference)}</p></div></div>
    <table class="wt-suites"><thead><tr><th>Suite</th><th>Cases</th>${engines.map(e => `<th>Identical (${esc(e)})</th>`).join('')}<th>Finding groups</th></tr></thead><tbody>
    ${detail.suites.map(s => `<tr title="${esc(s.about)}"><td><strong>${esc(s.name)}</strong><small>${esc(s.about)}</small></td><td>${s.cases}${s.skipped ? `<small>${s.skipped} skipped</small>` : ''}</td>
      ${engines.map(e => `<td>${s.identical[e] ?? 0} <span class="wt-pct">${pct(s.identical[e] ?? 0, s.cases)}%</span></td>`).join('')}
      <td>${s.divergences.length}</td></tr>`).join('')}</tbody></table>
    <h4>Divergences <span>${findings.length} groups, each with its first reproducer</span></h4>
    ${findings.length ? findings.map(([suite, d]) => findingHTML(suite, d)).join('') : '<p class="wt-clean">Every case identical to Agave: outcome, error, every account byte, logs and compute units.</p>'}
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
      ${c && c.cases ? `<div class="wt-score"><b>${pct(worst(c.identical), c.cases)}%</b><span>identical at ${esc(c.short)}</span><span>${c.cases.toLocaleString()} cases · ${c.behavior} behavior groups</span></div>` : ''}</div>`; }).join('')}
  </div>
  ${targets.length ? `<div class="wt-grid">
    <section class="wt-timeline"><h4>Commits <span>${hosted ? 'snapshot' : 'newest first'}</span></h4>${targets.map(t => t.commits.map(c => commitRow(t, c)).join('')).join('')}</section>
    <section>${detailHTML()}</section></div>`
    : `<div class="empty-state"><div class="empty-symbol">◎</div><h3>No commits checked yet</h3><p>Run <code>node watchtower/watch.mjs</code> to check the latest commit of every tracked runtime.</p></div>`}`;
  root.querySelectorAll('.wt-commit').forEach(b => b.onclick = () => open(b.dataset.target, b.dataset.sha));
}

async function open(target, sha) {
  selected = {target, sha};
  detail = null;
  render();
  try { detail = await load(`/api/watchtower/${target}/${sha}`); } catch { detail = {status: 'missing', short: sha.slice(0, 7), log: 'Result file not found.'}; }
  render();
}

export async function renderWatchtower(el, isHosted) {
  root = el; hosted = isHosted;
  try { index = await load('/api/watchtower'); } catch { index = {targets: []}; }
  render();
  const top = [...index.targets].sort((a, b) => latestScore(b) - latestScore(a))[0];
  if (top?.commits[0] && !selected) open(top.id, top.commits[0].sha);
}
