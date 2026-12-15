import fs from 'node:fs/promises';
import path from 'node:path';
import { directState } from './direct-goal-store.js';
import { describeDirectContinuation } from './direct-goal-continuation.js';
import { setupConfigDir } from './setup/settings.js';

// Owner-local read-only view. Never sends source, raw diagnostics or credentials.
export async function directGoalOwnerSummary(root=path.join(setupConfigDir(),'direct-goals')){
  const items: {name:string;mtime:number}[]=[];
  try{
    for(const entry of await fs.readdir(root,{withFileTypes:true})){
      if(!entry.isFile()||!/^[a-f0-9]{64}\.json$/.test(entry.name))continue;
      const stat=await fs.lstat(path.join(root,entry.name)).catch(()=>undefined);
      if(stat?.isFile()&&stat.size<=1024*1024)items.push({name:entry.name,mtime:stat.mtimeMs});
    }
  }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  items.sort((a,b)=>b.mtime-a.mtime);
  const goals=[];let unreadable=0;
  const observedAt=Date.now();
  const counts={resume:0,wait:0,review:0,stop:0};
  for(const item of items.slice(0,100)){
    try{
      const s=directState.parse(JSON.parse(await fs.readFile(path.join(root,item.name),'utf8')));
      // Recorded snapshot only: no manifest, in-flight or model dispatch claims.
      const continuation=describeDirectContinuation(s,false,observedAt);
      const handoff=continuation.scheduledHandoff;
      counts[handoff.decision]++;
      goals.push({runId:s.runId,sessionId:s.sessionId,state:s.state,workspace:s.workspace,worktreePath:s.worktreePath,
        handoffDecision:handoff.decision,handoffReason:handoff.reason,
        remainingActions:Math.max(0,continuation.remainingActions),leaseActive:continuation.lease.active,
        leaseExpiresAt:continuation.lease.expiresAt,evidenceFreshness:'not-checked' as const,
        startedAt:s.startedAt,deadlineAt:s.deadlineAt,actions:s.actions.length,maxActions:s.spec.maxActions,
        criteria:s.spec.criteria.length,recordedEvidence:s.evidence.length,
        pending:s.actions.some(a=>a.status==='pending'),lastAction:s.actions.at(-1)?.kind,
        lastOutcome:s.actions.at(-1)?.status,lastFailure:s.actions.at(-1)?.failure});
    }catch{unreadable++;}
  }
  return {goals,counts,observedAt:new Date(observedAt).toISOString(),unreadable,truncated:items.length>100,
    note:'Recorded snapshot only; live evidence and in-flight work are not checked. Resume means review live MCP status first. Counts cover readable displayed records only.'};
}
