const status=document.getElementById('status');
const goals=document.getElementById('goals');
const token=document.querySelector('meta[name="rwmcp-setup-token"]').content;
const refreshButton=document.getElementById('refresh');
const filter=document.getElementById('handoff-filter');
const summary=document.getElementById('summary');
let recorded=null;
const labels={resume:'Review to resume',wait:'Lease held',review:'Needs review',stop:'Terminal / limit'};
function el(tag,value){const n=document.createElement(tag);n.textContent=String(value??'-');return n;}
function render(){
  if(!recorded)return;
  goals.replaceChildren();summary.replaceChildren();
  for(const [key,label] of Object.entries(labels)){
    const item=el('div','');item.append(el('strong',recorded.counts[key]),el('span',label));summary.append(item);
  }
  const selected=recorded.goals.filter(g=>filter.value==='all'||g.handoffDecision===filter.value);
  if(!selected.length)goals.append(el('p','No matching recorded goals.'));
  for(const g of selected){
    const card=el('article','');
    card.append(el('h2',g.state.toUpperCase()+' - '+(labels[g.handoffDecision]??'Unknown')),el('p',g.workspace+' / '+g.worktreePath));
    card.append(el('p','Recorded reason: '+g.handoffReason));
    const bar=el('progress','');bar.max=g.maxActions;bar.value=g.actions;bar.setAttribute('aria-label','Used action budget');card.append(bar);
    card.append(el('p','Actions: '+g.actions+'/'+g.maxActions+' | Remaining: '+g.remainingActions+' | Recorded criteria: '+g.recordedEvidence+'/'+g.criteria));
    card.append(el('p','Last: '+(g.lastAction??'none')+' / '+(g.lastOutcome??'none')+(g.lastFailure?' / '+g.lastFailure:'')));
    card.append(el('p','Lease: '+(g.leaseActive?'Recorded active until '+g.leaseExpiresAt:'Not active at observation')+' | Evidence: not live checked'));
    card.append(el('p','Deadline: '+g.deadlineAt+(g.pending?' | Pending action (inspect in chat)':'')),el('small','Run '+g.runId+' | Session '+g.sessionId));
    goals.append(card);
  }
}
async function refresh(){
  if(refreshButton.disabled)return;
  refreshButton.disabled=true;
  try{
    const response=await fetch('/api/direct-goals',{headers:{'x-rwmcp-setup-token':token},cache:'no-store'});
    if(!response.ok)throw new Error('HTTP '+response.status);
    recorded=await response.json();render();
    status.textContent=recorded.goals.length+' recorded goals | '+recorded.unreadable+' unreadable'+(recorded.truncated?' | List truncated':'')+' | Observed '+recorded.observedAt+' | '+recorded.note;
  }catch(e){
    recorded=null;goals.replaceChildren();summary.replaceChildren();status.textContent='Cannot read goal status: '+e.message;
  }finally{refreshButton.disabled=false;}
}
refreshButton.addEventListener('click',refresh);filter.addEventListener('change',render);refresh();
