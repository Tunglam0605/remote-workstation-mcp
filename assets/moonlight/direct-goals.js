const status=document.getElementById('status');
const goals=document.getElementById('goals');
const token=document.querySelector('meta[name="rwmcp-setup-token"]').content;
function el(tag,value){const n=document.createElement(tag);n.textContent=String(value??'—');return n;}
async function refresh(){
  try{
    const response=await fetch('/api/direct-goals',{headers:{'x-rwmcp-setup-token':token},cache:'no-store'});
    if(!response.ok)throw new Error('HTTP '+response.status);
    const data=await response.json();goals.replaceChildren();
    status.textContent=data.goals.length+' goals · '+data.unreadable+' unreadable · '+data.note;
    for(const g of data.goals){
      const card=el('article','');card.append(el('h2',g.state.toUpperCase()),el('p',g.workspace+' / '+g.worktreePath));
      const bar=el('progress','');bar.max=g.maxActions;bar.value=g.actions;card.append(bar);
      card.append(el('p','Actions: '+g.actions+'/'+g.maxActions+' · Recorded criteria: '+g.recordedEvidence+'/'+g.criteria));
      card.append(el('p','Last: '+(g.lastAction??'none')+' / '+(g.lastOutcome??'none')+(g.lastFailure?' / '+g.lastFailure:'')));
      card.append(el('p','Deadline: '+g.deadlineAt+(g.pending?' · Pending action (inspect in chat)':'')),el('small','Run '+g.runId+' · Session '+g.sessionId));
      goals.append(card);
    }
  }catch(e){status.textContent='Cannot read goal status: '+e.message;}
}
document.getElementById('refresh').addEventListener('click',refresh);refresh();
