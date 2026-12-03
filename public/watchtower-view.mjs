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

async function load(route) {
  const url = hosted ? route.replace('/api/watchtower', 'watchtower') + '.json' : route;
  const r = await fetch(hosted && route === '/api/watchtower' ? 'watchtower/index.json' : url);
  if (!r.ok) throw Error('Not available');
  return r.json();
}

function scoreBar(c) {
  const ok = pct(Math.min(c.identical.eager, c.identical.lazy), c.cases);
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
  const findings = detail.suites.flatMap(s => s.divergences.map(d => [s.name, d]))
    .sort((a, b) => SEVERITY.findIndex(x => x[0] === severity(a[1])) - SEVERITY.findIndex(x => x[0] === severity(b[1])) || b[1].count - a[1].count);
  return `<div class="wt-detail">
    <div class="wt-detail-head"><div><div class="eyebrow">${esc(detail.target)} · ${esc(detail.short)}</div><h3>${esc(detail.message)}</h3>
    <p>${esc(detail.author)} · ${esc((detail.date || '').slice(0, 10))} · checked in ${esc(detail.seconds)} s against ${esc(detail.reference)}</p></div></div>
    <table class="wt-suites"><thead><tr><th>Suite</th><th>Cases</th><th>Identical (eager)</th><th>Identical (lazy)</th><th>Finding groups</th></tr></thead><tbody>
    ${detail.suites.map(s => `<tr title="${esc(s.about)}"><td><strong>${esc(s.name)}</strong><small>${esc(s.about)}</small></td><td>${s.cases}</td>
      <td>${s.identical.eager} <span class="wt-pct">${pct(s.identical.eager, s.cases)}%</span></td><td>${s.identical.lazy} <span class="wt-pct">${pct(s.identical.lazy, s.cases)}%</span></td>
      <td>${s.divergences.length}</td></tr>`).join('')}</tbody></table>
    <h4>Divergences <span>${findings.length} groups, each with its first reproducer</span></h4>
    ${findings.length ? findings.map(([suite, d]) => findingHTML(suite, d)).join('') : '<p class="wt-clean">Every case identical to Agave: outcome, error, every account byte, logs and compute units.</p>'}
  </div>`;
}

function render() {
  const targets = index?.targets || [];
  root.innerHTML = `
  <div class="wt-top">
    <div class="wt-ref"><span class="wt-dot"></span><div><small>Reference</small><strong>${esc(index?.reference?.name || 'LiteSVM')}</strong><p>${esc(index?.reference?.about || '')}</p></div></div>
    ${targets.map(t => { const c = t.commits[0]; return `<div class="wt-target"><div><small>Tracked runtime</small><strong>${esc(t.name)}</strong><p>${esc(t.about)}</p>
      <a href="${esc(t.repo.replace(/\.git$/, ''))}" target="_blank" rel="noreferrer">${esc(t.repo.replace('https://github.com/', '').replace(/\.git$/, ''))} ↗</a></div>
      ${c && c.cases ? `<div class="wt-score"><b>${pct(Math.min(c.identical.eager, c.identical.lazy), c.cases)}%</b><span>identical at ${esc(c.short)}</span><span>${c.cases.toLocaleString()} cases · ${c.behavior} behavior groups</span></div>` : ''}</div>`; }).join('')}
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
  const first = index.targets[0]?.commits[0];
  if (first && !selected) open(index.targets[0].id, first.sha);
}
