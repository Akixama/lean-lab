// Lean Escrow: a SOL escrow written and proved in Lean, compiled by lean-svm, live on devnet.
// Wallets are found through the Wallet Standard (Phantom, Solflare, Backpack and others); the page builds
// transactions itself and asks the wallet to sign and send them on devnet.
import {escrowAddress, openInstructions, releaseInstruction, refundInstruction, reclaimInstruction, decodeEscrow, ESCROW_SIZE} from './escrow-client.mjs';

const RPC = 'https://api.devnet.solana.com';
const CHAIN = 'solana:devnet';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const explorer = (kind, id) => `https://explorer.solana.com/${kind}/${id}?cluster=devnet`;

// ---- base58
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58decode(s) {
  let n = 0n;
  for (const c of s) { const v = ALPHABET.indexOf(c); if (v < 0) throw Error('Not a Solana address'); n = n * 58n + BigInt(v); }
  const bytes = [];
  while (n > 0n) { bytes.unshift(Number(n & 255n)); n >>= 8n; }
  for (const c of s) { if (c !== '1') break; bytes.unshift(0); }
  return new Uint8Array(bytes);
}
function b58encode(buf) {
  let n = 0n;
  for (const b of buf) n = n * 256n + BigInt(b);
  let s = '';
  while (n > 0n) { s = ALPHABET[Number(n % 58n)] + s; n /= 58n; }
  for (const b of buf) { if (b !== 0) break; s = '1' + s; }
  return s;
}
const sha256 = async b => new Uint8Array(await crypto.subtle.digest('SHA-256', b));
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// ---- RPC and transactions
async function rpc(method, params = []) {
  const r = await fetch(RPC, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params})});
  const body = await r.json();
  if (body.error) throw Error(body.error.message);
  return body.result;
}
const shortvec = n => { const out = []; do { let b = n & 0x7f; n >>= 7; if (n) b |= 0x80; out.push(b); } while (n); return out; };

/** An unsigned legacy transaction (empty signature slots), fee payer first. */
async function unsignedTransaction(instructions, feePayer) {
  const metas = [];
  const add = (pubkey, isSigner, isWritable) => {
    let m = metas.find(x => same(x.pubkey, pubkey));
    if (!m) metas.push(m = {pubkey, isSigner: false, isWritable: false});
    m.isSigner ||= isSigner; m.isWritable ||= isWritable;
  };
  add(feePayer, true, true);
  for (const ix of instructions) { for (const k of ix.keys) add(k.pubkey, k.isSigner, k.isWritable); add(ix.programId, false, false); }
  const [payer, ...rest] = metas;
  const rank = m => (m.isSigner ? 0 : 2) + (m.isWritable ? 0 : 1);
  const keys = [payer, ...rest.sort((a, b) => rank(a) - rank(b))];
  const index = pk => keys.findIndex(k => same(k.pubkey, pk));
  const {value: {blockhash}} = await rpc('getLatestBlockhash', [{commitment: 'confirmed'}]);
  const bytes = [
    keys.filter(k => k.isSigner).length, keys.filter(k => k.isSigner && !k.isWritable).length, keys.filter(k => !k.isSigner && !k.isWritable).length,
    ...shortvec(keys.length), ...keys.flatMap(k => [...k.pubkey]), ...b58decode(blockhash), ...shortvec(instructions.length),
    ...instructions.flatMap(ix => [index(ix.programId), ...shortvec(ix.keys.length), ...ix.keys.map(k => index(k.pubkey)), ...shortvec(ix.data.length), ...ix.data]),
  ];
  const signers = keys.filter(k => k.isSigner).length;
  return new Uint8Array([...shortvec(signers), ...new Array(64 * signers).fill(0), ...bytes]);
}

// ---- Wallet Standard
const wallets = [];
function listenForWallets() {
  const register = (...ws) => { for (const w of ws) if (w.chains?.includes(CHAIN) && w.features?.['solana:signAndSendTransaction'] && !wallets.includes(w)) wallets.push(w); render(); };
  window.addEventListener('wallet-standard:register-wallet', e => e.detail?.({register}));
  window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', {detail: {register}}));
}

let root = null, deployment = null, watch = null, wallet = null, account = null, escrows = [], status = '', busy = false;

async function send(instructions) {
  const tx = await unsignedTransaction(instructions, account.publicKey);
  const [res] = await wallet.features['solana:signAndSendTransaction'].signAndSendTransaction({account, transaction: tx, chain: CHAIN});
  const sig = b58encode(res.signature);
  for (let i = 0; i < 40; i++) {
    const {value: [st]} = await rpc('getSignatureStatuses', [[sig]]);
    if (st?.err) throw Object.assign(Error(`Transaction failed: ${JSON.stringify(st.err)}`), {sig});
    if (st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized') return sig;
    await new Promise(r => setTimeout(r, 1000));
  }
  return sig;
}

async function loadEscrows() {
  if (!account || !deployment) { escrows = []; return; }
  const me = b58encode(account.publicKey);
  const find = offset => rpc('getProgramAccounts', [deployment.programId, {encoding: 'base64', commitment: 'confirmed',
    filters: [{dataSize: ESCROW_SIZE}, {memcmp: {offset, bytes: me}}]}]);
  const [paid, owed] = await Promise.all([find(0), find(32)]);
  escrows = [...paid.map(a => ({...a, role: 'payer'})), ...owed.map(a => ({...a, role: 'payee'}))].map(a => {
    const data = Uint8Array.from(atob(a.account.data[0]), c => c.charCodeAt(0));
    return {address: a.pubkey, lamports: a.account.lamports, role: a.role, ...decodeEscrow(data)};
  }).filter(e => e.open);
}

async function act(label, fn) {
  if (busy) return;
  busy = true; status = `${label}: waiting for your wallet…`; render();
  try { const sig = await fn(); status = `${label}: confirmed. <a href="${explorer('tx', sig)}" target="_blank" rel="noreferrer">View transaction ↗</a>`; await loadEscrows(); }
  catch (e) { status = `${label} failed: ${esc(e.message)}${e.sig ? ` <a href="${explorer('tx', e.sig)}" target="_blank" rel="noreferrer">↗</a>` : ''}`; }
  busy = false; render();
}

async function connect(w) {
  wallet = w;
  const {accounts} = await w.features['standard:connect'].connect();
  account = accounts[0];
  await loadEscrows();
  render();
}

async function openEscrow(form) {
  const payee = b58decode(form.payee.value.trim());
  if (payee.length !== 32) throw Error('The payee is not a Solana address');
  const amount = Math.round(Number(form.amount.value) * 1e9);
  if (!(amount > 0)) throw Error('Enter an amount');
  const deadline = Math.floor(Date.now() / 1000 + Number(form.hours.value) * 3600);
  const programId = b58decode(deployment.programId);
  const seed = 'le' + Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');
  const escrow = await escrowAddress(sha256, account.publicKey, seed, programId);
  const rent = await rpc('getMinimumBalanceForRentExemption', [ESCROW_SIZE]);
  return send(openInstructions({payer: account.publicKey, payee, escrow, seed, programId, lamports: rent + amount, amount, deadline}));
}

const THEOREMS = [
  ['release_requires_payer_signature', 'Without the payer’s signature, Release fails and changes nothing.'],
  ['refund_requires_payee_signature', 'Without the payee’s signature, Refund fails and changes nothing.'],
  ['reclaim_requires_payer_signature', 'Without the payer’s signature, Reclaim fails and changes nothing.'],
  ['pay_moves_exactly_amount', 'Paying the payee moves exactly the recorded amount: the escrow loses it, the payee gains it.'],
  ['drain_empties_and_conserves', 'Closing empties the escrow into the recipient; no lamport is created or lost.'],
  ['drain_rejects_overflow', 'A close that would overflow the recipient’s balance fails and changes nothing.'],
];

function escrowRow(e) {
  const now = Date.now() / 1000, due = Number(e.deadline) <= now;
  const other = b58encode(e.role === 'payer' ? e.payee : e.payer);
  const actions = e.role === 'payer'
    ? `<button class="button primary" data-act="release" data-id="${e.address}">Release to payee</button>${due ? `<button class="button secondary" data-act="reclaim" data-id="${e.address}">Reclaim</button>` : ''}`
    : `<button class="button secondary" data-act="refund" data-id="${e.address}">Refund to payer</button>`;
  return `<tr><td><span class="esc-role ${e.role}">${e.role === 'payer' ? 'You pay' : 'You receive'}</span></td>
    <td><a href="${explorer('address', other)}" target="_blank" rel="noreferrer"><code>${esc(other.slice(0, 4))}…${esc(other.slice(-4))}</code></a></td>
    <td><b>${(Number(e.amount) / 1e9).toLocaleString(undefined, {maximumFractionDigits: 9})} SOL</b></td>
    <td>${new Date(Number(e.deadline) * 1000).toLocaleString()}${due ? ' <small>passed</small>' : ''}</td>
    <td class="esc-actions">${actions}</td></tr>`;
}

function render() {
  if (!root) return;
  const d = deployment;
  const suite = watch;
  root.innerHTML = `
  <div class="esc-top">
    <div class="esc-card esc-hero"><small>Program on devnet</small>
      ${d ? `<a href="${explorer('address', d.programId)}" target="_blank" rel="noreferrer"><code>${esc(d.programId)}</code> ↗</a>
      <p>${d.elfSize.toLocaleString()} bytes of sBPF compiled from <a href="escrow/Escrow.lean" target="_blank">Escrow.lean</a> by lean-svm · SHA-256 <code>${esc(d.elfSha256.slice(0, 16))}…</code></p>`
      : '<p>Deploying to devnet soon. Everything below runs once it is live; Watchtower already checks the program on every runtime.</p>'}</div>
    <div class="esc-card"><small>Proved in Lean</small><b>${THEOREMS.length} theorems</b><p>Kernel-checked, no <code>sorry</code>. Statements below.</p></div>
    <div class="esc-card"><small>Same on every runtime</small>${suite ? `<b>${suite}</b><p>Watchtower runs ${suite.split(' ')[0]} escrow scenarios on every tracked runtime.</p>` : '<p>See the Watchtower view.</p>'}</div>
  </div>
  <div class="esc-grid">
    <section class="esc-panel">
      <h4>Use it <span>devnet SOL only</span></h4>
      ${!deployment ? '<p>The program is not on devnet yet.</p>' : !account ? (wallets.length
        ? `<p>Connect a wallet set to devnet.</p><div class="esc-wallets">${wallets.map((w, i) => `<button class="button primary" data-wallet="${i}">${w.icon ? `<img src="${esc(w.icon)}" alt="" width="18" height="18">` : ''}Connect ${esc(w.name)}</button>`).join('')}</div>`
        : '<p>No Solana wallet found in this browser. Install Phantom, Solflare or Backpack, switch it to devnet, and reload.</p>')
      : `<p class="esc-me">Connected <code>${esc(b58encode(account.publicKey).slice(0, 4))}…${esc(b58encode(account.publicKey).slice(-4))}</code> · <a href="https://faucet.solana.com" target="_blank" rel="noreferrer">Get devnet SOL ↗</a></p>
        <form class="esc-form" id="esc-open">
          <label>Payee address<input name="payee" required placeholder="Solana address" autocomplete="off"></label>
          <label>Amount (SOL)<input name="amount" type="number" min="0.000000001" step="any" required value="0.1"></label>
          <label>You can reclaim after (hours)<input name="hours" type="number" min="0" step="any" required value="24"></label>
          <button class="button primary" ${busy ? 'disabled' : ''}>Lock SOL in escrow</button>
        </form>`}
      ${status ? `<p class="esc-status">${status}</p>` : ''}
    </section>
    <section class="esc-panel">
      <h4>Your escrows <span>${account ? `${escrows.length} open` : 'connect to see them'}</span></h4>
      ${escrows.length ? `<table class="esc-table"><tbody>${escrows.map(escrowRow).join('')}</tbody></table>` : `<p class="esc-empty">${account ? 'None open. Lock some SOL for someone, or ask them to lock some for you.' : ''}</p>`}
    </section>
  </div>
  <section class="esc-panel esc-proofs"><h4>What is proved <span>about the program's own code, in lean-svm's model of its memory</span></h4>
    <ul>${THEOREMS.map(([name, text]) => `<li><code>${name}</code><span>${text}</span></li>`).join('')}</ul>
    <p class="esc-note">Proofs cover the signer checks of every exit and the lamport arithmetic of each transfer; that the recipients are the recorded parties and the deadline check are enforced in code and exercised by Watchtower's escrow suite, not proved. lean-svm's certified compiler relates the model to the emitted sBPF.</p>
  </section>`;
  root.querySelectorAll('[data-wallet]').forEach(b => b.onclick = () => connect(wallets[Number(b.dataset.wallet)]).catch(e => { status = esc(e.message); render(); }));
  root.querySelector('#esc-open')?.addEventListener('submit', e => { e.preventDefault(); act('Lock', () => openEscrow(e.target)); });
  root.querySelectorAll('[data-act]').forEach(b => b.onclick = () => {
    const e = escrows.find(x => x.address === b.dataset.id);
    const keys = {payer: e.payer, payee: e.payee, escrow: b58decode(e.address), programId: b58decode(deployment.programId)};
    const ix = {release: releaseInstruction, refund: refundInstruction, reclaim: reclaimInstruction}[b.dataset.act](keys);
    act(b.textContent, () => send([ix]));
  });
}

export async function renderEscrow(el, hosted) {
  root = el;
  try { const r = await fetch('escrow/deployment.json'); const d = r.ok ? await r.json() : null; deployment = d?.programId ? d : null; } catch { deployment = null; }
  try {
    const index = await (await fetch(hosted ? 'watchtower/index.json' : '/api/watchtower')).json();
    const rows = index.targets.map(t => ({name: t.name, s: t.commits[0]?.suites?.find(s => s.name === 'escrow')})).filter(r => r.s);
    if (rows.length) watch = `${rows[0].s.cases} cases · ${rows.map(r => `${r.name} ${Math.min(...Object.values(r.s.identical))}`).join(' · ')}`;
  } catch {}
  if (!wallets.length) listenForWallets();
  render();
}
