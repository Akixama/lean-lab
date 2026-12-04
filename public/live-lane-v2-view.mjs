const API = '/api/live-lane/v2';
const mounted = new WeakMap();
const MAX_U32 = 4294967295n;
const MAX_U64 = 18446744073709551615n;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function field(labelText, concealed = false) {
  const label = el('label', null, 'lane-v2-field');
  const input = el('input');
  input.type = concealed ? 'password' : 'text';
  input.inputMode = 'numeric';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.maxLength = concealed ? 10 : 20;
  input.required = true;
  label.append(el('span', labelText), input);
  return {label,input};
}

function button(text, type = 'button') {
  const item = el('button', text, 'button');
  item.type = type;
  return item;
}

function decimal(value, maximum, allowZero) {
  if (!/^(?:0|[1-9][0-9]{0,19})$/.test(value)) return null;
  const n = BigInt(value);
  return n <= maximum && (allowZero || n > 0n) ? value : null;
}

function txReference(cluster, signature, label) {
  if (typeof signature !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature)) return null;
  if (cluster !== 'devnet') return el('code', label + ': ' + signature, 'lane-v2-reference');
  const link = el('a', label, 'lane-v2-reference');
  link.href = 'https://explorer.solana.com/tx/'+encodeURIComponent(signature)+'?cluster=devnet';
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function appendTx(parent, cluster, signature, label) {
  const link = txReference(cluster, signature, label);
  if (link) parent.append(link);
}

function details(label, data) {
  const node = el('details');
  node.append(el('summary', label),el('pre',JSON.stringify(data,null,2)));
  return node;
}

class LaneRequestError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}

async function request(path, data) {
  const init = data === undefined ? {cache:'no-store'} : {
    method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify(data),
    cache:'no-store',
  };
  const response = await fetch(API+path,init);
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload || typeof payload !== 'object') {
    throw new LaneRequestError(
      typeof payload?.error === 'string' ? payload.error : 'Live Lane returned an unexpected response.',
      response.status,
    );
  }
  return payload;
}

function panel(kicker, title, description) {
  const node = el('section', null, 'lane-panel lane-v2-panel');
  const note = el('p', description);
  const status = el('p', '', 'lane-v2-status');
  status.setAttribute('role','status');
  status.setAttribute('aria-live','polite');
  node.append(el('p',kicker,'eyebrow'),el('h2',title),note,status);
  return {node,status};
}

export function renderLiveLaneV2(root, hosted) {
  if (mounted.has(root) && root.contains(mounted.get(root))) return;
  const mount = el('div', null, 'lane-v2');
  mounted.set(root,mount);
  root.replaceChildren(mount);

  const top = el('div', null, 'lane-v2-top');
  const environment = el('p', hosted ? 'Hosted preview · read only' : 'Checking the local coordinator…');
  environment.setAttribute('role','status');
  const refresh = button('Check connection');
  top.append(environment,refresh);
  const grid = el('div',null,'lane-v2-grid');
  const counter = panel('OPT-IN APPLICATION', 'Counter app', 'This separate app submits an update only after Lean Client and LiteSVM agree on the next counter state.');
  const auction = panel('PROOF SETTLEMENT', 'Sealed-bid auction', 'Both bids stay off-chain. Solana verifies which bidder won from two published commitments and a proof. No payments are made. The local prover can see both bids.');
  grid.append(counter.node,auction.node);
  mount.append(top,grid);

  const counterStateLabel = el('p', 'No counter loaded.', 'lane-v2-state');
  const create = button('Create or load counter');
  const counterForm = el('form',null,'lane-v2-form');
  const amount = field('Increment amount');
  amount.input.value = '1';
  const add = button('Run both engines and settle', 'submit');
  counterForm.append(amount.label,add);
  const counterReceipt = el('div', null, 'lane-v2-output');
  counter.node.append(counterStateLabel,create,counterForm,counterReceipt);

  const auctionForm = el('form',null,'lane-v2-form');
  const bidA = field('Bidder A · whole units',true);
  const bidB = field('Bidder B · whole units',true);
  const open = button('Seal both bids on-chain','submit');
  auctionForm.append(bidA.label,bidB.label,open);
  const settle = button('Generate proof and settle');
  const auctionRecord = el('div',null,'lane-v2-output');
  const proofRecord = el('div',null,'lane-v2-output');
  const caution = el('p','Demo only. One local coordinator runs both engines. The proof setup is not production-grade. Bids must be whole numbers from 0 to 4,294,967,295. Ties go to bidder A.','lane-v2-note');
  auction.node.append(auctionForm,settle,caution,auctionRecord,proofRecord);

  let enabled = false, cluster, busy = false, currentCounter, pendingAuction;
  let auctionOutcomeUncertain = false, counterOutcomeUncertain = false;

  function controls() {
    const offline = hosted || !enabled || busy;
    refresh.hidden = hosted;
    refresh.disabled = busy;
    create.disabled = offline || counterOutcomeUncertain;
    amount.input.disabled = add.disabled = offline || !currentCounter || counterOutcomeUncertain;
    bidA.input.disabled = bidB.input.disabled = open.disabled = offline || !!pendingAuction || auctionOutcomeUncertain;
    settle.disabled = offline || !pendingAuction || auctionOutcomeUncertain;
    mount.setAttribute('aria-busy',String(busy));
  }

  function setCounter(counterValue, address) {
    if (!counterValue || typeof counterValue.value !== 'string' ||
        typeof counterValue.sequence !== 'string' || !/^[0-9]{1,20}$/.test(counterValue.value) ||
        !/^[0-9]{1,20}$/.test(counterValue.sequence)) {
      currentCounter = undefined;
      counterStateLabel.textContent = 'No counter loaded.';
      counterStateLabel.removeAttribute('title');
      return;
    }
    currentCounter = counterValue;
    counterStateLabel.textContent = 'Value: '+counterValue.value+' · sequence '+counterValue.sequence;
    counterStateLabel.title = typeof address === 'string' ? address : '';
  }

  async function connect() {
    if (hosted || busy) return;
    busy = true;
    controls();
    environment.textContent = 'Checking the local coordinator…';
    try {
      const status = await request('');
      enabled = status.enabled === true;
      cluster = status.cluster;
      setCounter(status.counter,status.app);
      counterOutcomeUncertain = false;
      environment.textContent = enabled
        ? 'Network: '+(cluster === 'devnet' ? 'Solana devnet' : 'local Solana validator')
        : (status.reason || 'Live Lane v2 is not configured on this machine.');
    } catch {
      enabled = false;
      environment.textContent = 'Could not reach the Live Lane v2 coordinator.';
    } finally {
      busy = false;
      controls();
    }
  }

  async function run(statusNode, pendingText, action) {
    if (hosted || !enabled || busy) return;
    busy = true;
    controls();
    statusNode.textContent = pendingText;
    try { await action(); }
    finally {
      busy = false;
      controls();
    }
  }

  refresh.addEventListener('click',connect);
  create.addEventListener('click',() => run(counter.status,'Creating or loading the counter…',async () => {
    counterReceipt.replaceChildren();
    try {
      const response = await request('/counter',{});
      if (response.status !== 'created' && response.status !== 'existing') throw new Error('Unexpected counter response');
      setCounter(response.counter,response.app);
      counter.status.textContent = response.status === 'created' ? 'Counter created on-chain.' : 'Existing counter loaded.';
      appendTx(counterReceipt,cluster,response.signature,'Counter creation transaction');
    } catch {
      counterOutcomeUncertain = true;
      counter.status.textContent = 'Creation could not be confirmed. Check the connection and latest state before trying again.';
    }
  }));

  counterForm.addEventListener('submit',event => {
    event.preventDefault();
    if (!currentCounter || busy || counterOutcomeUncertain) return;
    const delta = decimal(amount.input.value,MAX_U64,false);
    if (delta == null) {
      counter.status.textContent = 'Enter a positive whole increment no greater than 18,446,744,073,709,551,615.';
      return;
    }
    const sequence = currentCounter.sequence;
    return run(counter.status,'Running both engines…',async () => {
      counterReceipt.replaceChildren();
      try {
        const result = await request('/counter/add',{amount:delta,sequence});
        if (result.counter) setCounter(result.counter,result.app);
        if (result.status === 'settled') {
          counter.status.textContent = 'Both engines agreed. The counter update was confirmed.';
          appendTx(counterReceipt,cluster,result.signature,'Confirmed counter transaction');
          if (result.receipt) counterReceipt.append(details('Engine receipt',result.receipt));
        } else if (result.status === 'not-settled') {
          counter.status.textContent = result.reason || 'No update was sent.';
          if (!result.counter) counterOutcomeUncertain = true;
        } else throw new Error('Unexpected counter response');
      } catch {
        counterOutcomeUncertain = true;
        counter.status.textContent = 'The update could not be confirmed. Check the latest state before trying again.';
      }
    });
  });

  auctionForm.addEventListener('submit',event => {
    event.preventDefault();
    if (pendingAuction || auctionOutcomeUncertain || busy) return;
    const a = decimal(bidA.input.value,MAX_U32,true);
    const b = decimal(bidB.input.value,MAX_U32,true);
    if (a == null || b == null) {
      auction.status.textContent = 'Enter both bids as whole numbers from 0 to 4,294,967,295.';
      return;
    }
    return run(auction.status,'Publishing the bid commitments…',async () => {
      auctionRecord.replaceChildren();
      proofRecord.replaceChildren();
      bidA.input.value = bidB.input.value = '';
      try {
        const result = await request('/auction/open',{bidA:a,bidB:b});
        if (result.status !== 'sealed' || typeof result.auction !== 'string') throw new Error('Unexpected auction response');
        pendingAuction = result.auction;
        auction.status.textContent = 'Commitments confirmed. The auction can now be settled without publishing the bids.';
        appendTx(auctionRecord,cluster,result.signature,'Bid commitments transaction');
        auctionRecord.append(details('Public commitments',{auction:result.auction,bidderA:result.commitA,bidderB:result.commitB}));
      } catch {
        auctionOutcomeUncertain = true;
        auction.status.textContent = 'The commitments could not be confirmed. Check the coordinator before opening another auction.';
      }
    });
  });

  settle.addEventListener('click',() => {
    if (!pendingAuction || auctionOutcomeUncertain || busy) return;
    const address = pendingAuction;
    return run(auction.status,'Generating the proof and submitting it to Solana…',async () => {
      proofRecord.replaceChildren();
      try {
        const result = await request('/auction/settle',{auction:address});
        if (result.status !== 'proved' || ![1,2].includes(Number(result.winner))) throw new Error('Unexpected proof response');
        const winner = Number(result.winner) === 1 ? 'A' : 'B';
        pendingAuction = undefined;
        auction.status.textContent = 'Proof verified on-chain. Bidder '+winner+' won. Neither amount was published.';
        appendTx(proofRecord,cluster,result.signature,'Confirmed proof settlement transaction');
        proofRecord.append(details('Public result',{auction:address,winner:'Bidder '+winner,bidderA:result.commitA,bidderB:result.commitB}));
      } catch {
        auctionOutcomeUncertain = true;
        auction.status.textContent = 'Proof settlement could not be confirmed. Check the auction account before submitting again.';
      }
    });
  });

  controls();
  if (!hosted) void connect();
}
