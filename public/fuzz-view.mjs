// Fuzz view: starts a differential campaign on the local server and renders it live.
const ENGINES = [['lean-spec', 'Lean spec', 'The Lean definition the theorems describe, run with SolanaM.runEntry', 'λ'],
  ['leansol', 'leansol', 'Compiled sBPF in the Lean runtime', 'L'],
  ['litesvm', 'LiteSVM', 'Compiled sBPF in Agave', 'S'],
  ['jit-eager', 'JIT eager', 'lean-svm-jit, eager mode', 'Je'],
  ['jit-lazy', 'JIT lazy', 'lean-svm-jit, lazy mode', 'Jl']];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
let timer = null, root = null, hosted = false;

async function api(route, body) {
  const r = await fetch(route, body ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {});
  const data = await r.json();
  if (!r.ok) throw Error(data.error || 'Request failed');
  return data;
}

function caseText(c) {
  const accounts = c.accounts.map((a, i) => `  ${i}. ${a.name.padEnd(12)} owner=${a.owner.padEnd(8)} lamports=${a.lamports}${a.signer ? ' signer' : ''}${a.writable ? ' writable' : ''}${a.data ? `\n     data=${a.data}` : ''}`);
  return `instruction ${c.instruction || '(empty)'}\naccounts${accounts.length ? '\n' + accounts.join('\n') : ' (none)'}`;
}

function findingHTML(f) {
  const out = f.outcomes || {};
  const groups = new Map();
  for (const [e] of ENGINES) if (e in out) { const k = out[e]; groups.set(k, [...(groups.get(k) || []), e]); }
  const chips = ENGINES.filter(([e]) => e in out).map(([e, name]) => {
    const minority = (groups.get(out[e]) || []).length < Math.max(...[...groups.values()].map(g => g.length));
    return `<span class="fz-chip ${minority ? 'odd' : ''}"><b>${esc(name)}</b>${esc(out[e])}</span>`;
  }).join('');
  const fields = (f.diffs || []).map(d => `<li><code>${esc(d.field)}</code> splits ${esc(d.split.replaceAll(' | ', '  vs  '))}</li>`).join('');
  return `<article class="fz-finding ${f.known ? 'known' : 'new'}">
    <header><span class="fz-tag">${f.known ? 'Known' : 'New'}</span><strong>${esc(f.known ? f.label : (f.diffs || []).map(d => d.field).join(', ') + ' differ')}</strong><span class="fz-count">${f.count} case${f.count === 1 ? '' : 's'}</span></header>
    <div class="fz-chips">${chips}</div>
    ${f.known ? (f.ref ? `<p><a href="${esc(f.ref)}" target="_blank" rel="noreferrer">${esc(f.ref.replace('https://github.com/', ''))} ↗</a></p>` : '') :
      `<ul class="fz-fields">${fields}</ul><details ${f.minimized ? 'open' : ''}><summary>${f.minimized ? 'Minimal reproducer' : 'Example case (shrinking…)'}</summary><pre>${esc(caseText(f.example))}</pre></details>`}
  </article>`;
}

function render(s) {
  const running = s && !['idle', 'done', 'failed'].includes(s.phase);
  const pct = s?.total ? Math.round(100 * s.done / s.total) : 0;
  const fresh = (s?.findings || []).filter(f => !f.known), known = (s?.findings || []).filter(f => f.known);
  const cov = s?.coverage || {};
  root.innerHTML = `
  <div class="fz-grid">
    <section class="fz-panel fz-control">
      <h2>Differential fuzzer</h2>
      <p>Random and boundary inputs go to five executions of the same program. Every disagreement is grouped into a finding and shrunk to a minimal case.</p>
      <label class="field-label" for="fz-program">Program</label>
      <div class="select-wrap"><select id="fz-program"><option>Vault</option><option>Counter</option><option>Amm</option><option>CompilerRegression</option><option>HashCheck</option></select></div>
      <div class="field-row"><div><label class="field-label" for="fz-cases">Cases</label><input type="text" id="fz-cases" value="200" inputmode="numeric"></div>
      <div><label class="field-label" for="fz-seed">Seed</label><input type="text" id="fz-seed" placeholder="random" inputmode="numeric"></div></div>
      <button class="button primary full fz-start" id="fz-start" ${running || hosted ? 'disabled' : ''}>${running ? 'Campaign running…' : '▶ Start campaign'}</button>
      ${hosted ? '<p class="fz-note">Fuzzing needs the local workbench and its native toolchain.</p>' : ''}
      ${s?.error ? `<p class="error-note">${esc(s.error)}</p>` : ''}
    </section>
    <section class="fz-panel fz-stats">
      <div class="fz-head"><div><div class="eyebrow">${esc(s?.program || 'No campaign yet')}${s?.seed ? ' · seed ' + esc(s.seed) : ''}</div>
        <h2>${s && s.phase !== 'idle' ? `${s.done.toLocaleString()} / ${s.total.toLocaleString()} cases` : 'Ready'}</h2></div>
        <span class="fz-phase ${esc(s?.phase)}">${esc(s?.phase || 'idle')}</span></div>
      <div class="fz-bar"><i style="width:${pct}%"></i></div>
      <div class="fz-numbers">
        <div><b>${(s?.agreeing ?? 0).toLocaleString()}</b><span>no unexplained difference</span></div>
        <div><b class="${fresh.length ? 'hot' : ''}">${fresh.length}</b><span>new findings</span></div>
        <div><b>${known.length}</b><span>known differences</span></div>
        <div><b>${(s?.harnessErrors || []).length}</b><span>harness errors</span></div>
      </div>
      <div class="fz-engines">${ENGINES.map(([e, name, desc, mark]) => `<div title="${esc(desc)}"><span class="dial-core">${esc(mark)}</span><b>${esc(name)}</b><small>${(cov[e] || 0).toLocaleString()} reports</small></div>`).join('')}</div>
    </section>
  </div>
  <section class="fz-findings">
    ${fresh.length ? `<h3>New findings</h3>${fresh.map(findingHTML).join('')}` : ''}
    ${known.length ? `<h3>Known differences</h3>${known.map(findingHTML).join('')}` : ''}
    ${!s?.findings?.length ? `<div class="empty-state"><div class="empty-symbol">∿</div><h3>No findings yet</h3><p>Start a campaign. Results appear here as cases run.</p></div>` : ''}
  </section>
  ${s?.saved ? `<p class="fz-note">Saved to <code>${esc(s.saved)}</code> · binary ${esc((s.binaryHash || '').slice(0, 16))}</p>` : ''}`;
  root.querySelector('#fz-start').onclick = start;
  if (s?.program) root.querySelector('#fz-program').value = s.program;
}

async function poll() {
  clearTimeout(timer);
  let s;
  try { s = await api('/api/fuzz/status'); } catch (e) { s = {phase: 'failed', error: e.message, findings: []}; }
  if (!root.isConnected || root.classList.contains('hidden')) return;
  render(s);
  if (!['idle', 'done', 'failed'].includes(s.phase)) timer = setTimeout(poll, 1500);
}

async function start() {
  const program = root.querySelector('#fz-program').value;
  const cases = Number(root.querySelector('#fz-cases').value) || 200, seed = Number(root.querySelector('#fz-seed').value) || undefined;
  const button = root.querySelector('#fz-start');
  button.disabled = true; button.textContent = 'Building ' + program + '…';
  try {
    const source = (await (await fetch(`/examples/${program}.lean`)).text()).replaceAll('\r\n', '\n');
    const build = await api('/api/build', {program, source});
    await api('/api/fuzz/start', {buildId: build.id, source, cases, seed});
    poll();
  } catch (e) { button.disabled = false; button.textContent = '▶ Start campaign'; alert(e.message); }
}

export function renderFuzz(el, isHosted) {
  root = el; hosted = isHosted;
  if (hosted) return render({phase: 'idle', findings: []});
  render(null); poll();
}
