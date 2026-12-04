// Display only results from the local, explicitly configured devnet coordinator.
const won=board=>[[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]]
  .map(([a,b,c])=>board[a]===board[b]&&board[b]===board[c]?board[a]:0).find(Boolean);
export async function renderLiveLane(root,hosted) {
  root.innerHTML='<section class="lane-panel"><p class="eyebrow">SOLANA · OPT-IN</p><h2>Tic-tac-toe</h2><p data-lane-status role="status"></p><div class="lane-board" aria-label="Tic-tac-toe board"></div><div data-lane-receipt></div></section>';
  const status=root.querySelector('[data-lane-status]'),board=root.querySelector('.lane-board'),receipt=root.querySelector('[data-lane-receipt]');
  if(hosted){status.textContent='Live execution requires the local Workbench and a configured devnet program. This preview does not send transactions.';return;}
  status.textContent='Reading the devnet game…';
  let info, busy=false;
  const load=async ()=>{const r=await fetch('/api/live-lane',{cache:'no-store'});if(!r.ok)throw Error('Live Lane unavailable');return r.json();};
  try {info=await load();} catch(e){status.textContent=e.message;return;}
  if(!info.enabled){status.textContent=info.reason;return;}
  function show(text){
    const state=info.state,winner=won(state.board),finished=winner||state.board.every(Boolean);
    status.textContent=text??(winner?(['','X','O'][winner]+' wins on '+info.cluster+'.'):finished?'Draw on '+info.cluster+'.':'Move '+(BigInt(state.sequence)+1n)+' · '+(BigInt(state.sequence)%2n?'O':'X')+' to play');
    board.replaceChildren(...state.board.map((mark,cell)=>{
      const button=document.createElement('button');
      button.className='button lane-cell';
      button.textContent=['','X','O'][mark];
      button.setAttribute('aria-label','Cell '+(cell+1)+(mark?', '+button.textContent:', empty'));
      button.disabled=Boolean(mark||finished||busy);
      button.onclick=()=>move(cell);
      return button;
    }));
  }
  async function move(cell){
    if(busy)return;
    busy=true;show('Running both engines…');receipt.replaceChildren();
    let message;
    try{
      const response=await fetch('/api/live-lane/move',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cell,sequence:info.state.sequence})});
      const result=await response.json();
      if(!response.ok)throw Error(result.error||'Move failed');
      if(result.state)info.state=result.state;
      if(result.status==='settled'){
        const link=document.createElement('a');
        link.href='https://explorer.solana.com/tx/'+encodeURIComponent(result.signature)+'?cluster=devnet';
        link.textContent='View confirmed devnet transaction';
        link.target='_blank';link.rel='noopener noreferrer';
        const details=document.createElement('details');
        const label=document.createElement('summary');label.textContent='Engine receipt';
        const pre=document.createElement('pre');pre.textContent=JSON.stringify({digest:result.digest,signers:result.signers,engines:result.engines},null,2);
        const local=document.createElement('code');local.textContent='Local transaction: '+result.signature;
        details.append(label,pre);receipt.append(result.cluster==='devnet'?link:local,details);
      }else message=result.reason||'No state update was submitted.';
    }catch(e){
      message=e.message;
      try{const latest=await load();if(latest.enabled)info=latest;}catch{}
    }finally{busy=false;show(message);}
  }
  show();
}
