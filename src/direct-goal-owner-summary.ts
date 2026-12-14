import fs from 'node:fs/promises';
import path from 'node:path';
import { directState } from './direct-goal-store.js';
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
  for(const item of items.slice(0,100)){
    try{
      const s=directState.parse(JSON.parse(await fs.readFile(path.join(root,item.name),'utf8')));
      goals.push({runId:s.runId,sessionId:s.sessionId,state:s.state,workspace:s.workspace,worktreePath:s.worktreePath,
        startedAt:s.startedAt,deadlineAt:s.deadlineAt,actions:s.actions.length,maxActions:s.spec.maxActions,
        criteria:s.spec.criteria.length,recordedEvidence:s.evidence.length,
        pending:s.actions.some(a=>a.status==='pending'),lastAction:s.actions.at(-1)?.kind,
        lastOutcome:s.actions.at(-1)?.status,lastFailure:s.actions.at(-1)?.failure});
    }catch{unreadable++;}
  }
  return {goals,unreadable,truncated:items.length>100,note:'Recorded evidence is not live revalidated here. Use goal status and complete through MCP.'};
}
