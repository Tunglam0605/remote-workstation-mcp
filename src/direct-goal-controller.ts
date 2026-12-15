import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DirectGoalStore, directSpec, type DirectState, type DirectSpec, type DirectAction } from './direct-goal-store.js';
import { describeDirectFailure } from './direct-goal-failure.js';
import { describeDirectContinuation } from './direct-goal-continuation.js';
import { dependenciesSatisfied, dependentClosure, reviseCriterionGraph, type PlanRevision } from './direct-goal-graph.js';
import { assertToolScope } from './security/request-principal.js';
import type { WorkSessionStore } from './work-session.js';
import type { WorktreeManager } from './worktree-manager.js';
import type { PathGuard } from './security/path-guard.js';
import type { FilesystemAdapter } from './adapters/filesystem.js';
import type { GitAdapter } from './adapters/git.js';
import type { EngineeringWorkflowExecutionService } from './engineering-workflow-execution.js';
import type { WorkflowRunStore } from './workflow-run-store.js';

type Identity = { principalId:string; sessionId:string; workspace:string; worktreePath:string };
type GoalRef = { sessionId:string; runId:string; expectedRevision?:number; turnId?:string };
const TURN_LEASE_MS = 300_000;
const MANIFEST_READ_CONCURRENCY = 4;
const digest=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
const now=()=>new Date().toISOString();
const concise=(v:unknown)=>String(v).replace(/(?:bearer\s+|(?:token|password|api[_-]?key|secret)\s*[:=]\s*)[^\s,;]+/gi,'[redacted]').slice(0,2048);

export class DirectGoalController {
  private readonly active = new Set<string>();
  constructor(
    private readonly store:DirectGoalStore,
    private readonly sessions:Pick<WorkSessionStore,'inspect'>,
    private readonly trees:Pick<WorktreeManager,'status'>,
    private readonly paths:Pick<PathGuard,'resolveExisting'>,
    private readonly files:Pick<FilesystemAdapter,'read'|'patch'|'write'|'removeIfUnchanged'>,
    private readonly workflows:Pick<EngineeringWorkflowExecutionService,'run'>,
    private readonly runs:Pick<WorkflowRunStore,'get'>,
    private readonly git:Pick<GitAdapter,'rollbackBlob'>
  ) {}

  private async identity(sessionId:string):Promise<Identity> {
    const session=await this.sessions.inspect(sessionId,false);
    const tree=await this.trees.status(sessionId);
    if(!tree.workspace||!tree.worktreePath||!tree.repoPath||tree.worktreePath===tree.repoPath) throw new Error('DIRECT_GOAL_ISOLATED_WORKTREE_REQUIRED');
    const [a,b]=await Promise.all([this.paths.resolveExisting(tree.workspace,tree.worktreePath),this.paths.resolveExisting(tree.workspace,tree.repoPath)]);
    const rel=path.relative(b,a);
    if(!rel||(!rel.startsWith('..'+path.sep)&&rel!=='..'&&!path.isAbsolute(rel))) throw new Error('DIRECT_GOAL_ISOLATED_WORKTREE_REQUIRED');
    return {principalId:session.principalId,sessionId,workspace:tree.workspace,worktreePath:tree.worktreePath};
  }
  private check(s:DirectState|undefined,i:Identity,runId:string):DirectState {
    if(!s||s.runId!==runId) throw new Error('DIRECT_GOAL_RUN_MISMATCH');
    if(s.workspace!==i.workspace||s.worktreePath!==i.worktreePath) throw new Error('DIRECT_GOAL_WORKTREE_CHANGED');
    return s;
  }
  private assertRevision(s:DirectState,ref:GoalRef){
    if(s.spec.leaseRequired && ref.expectedRevision===undefined)
      throw new Error('DIRECT_GOAL_REVISION_REQUIRED');
    if(ref.expectedRevision!==undefined&&ref.expectedRevision!==s.revision)
      throw new Error('DIRECT_GOAL_STALE_REVISION: read status before another action.');
  }
  // Lease điều phối các lượt client trong một runtime; không thay thế xác thực chủ sở hữu.
  private assertLease(s:DirectState,ref:GoalRef){
    if(!s.spec.leaseRequired)return;
    if(!ref.turnId||s.turnLease?.holder!==ref.turnId||Date.now()>=Date.parse(s.turnLease.expiresAt))
      throw new Error('DIRECT_GOAL_TURN_LEASE_REQUIRED: acquire or renew using resume.');
  }
  private claimLease(s:DirectState,ref:GoalRef){
    if(!s.spec.leaseRequired){
      if(ref.turnId)throw new Error('DIRECT_GOAL_LEASE_NOT_ENABLED');
      return;
    }
    if(!ref.turnId)throw new Error('DIRECT_GOAL_TURN_ID_REQUIRED');
    const current=s.turnLease;
    if(current&&Date.now()<Date.parse(current.expiresAt)&&current.holder!==ref.turnId)
      throw new Error('DIRECT_GOAL_TURN_LEASE_HELD');
    s.turnLease={holder:ref.turnId,expiresAt:new Date(Math.min(Date.now()+TURN_LEASE_MS,Date.parse(s.deadlineAt))).toISOString()};
  }
  private key(i:Identity){return JSON.stringify([i.principalId,i.sessionId]);}
  private async exclusive<T>(i:Identity,fn:()=>Promise<T>):Promise<T>{
    const key=this.key(i); if(this.active.has(key))throw new Error('DIRECT_GOAL_ACTION_ACTIVE');
    this.active.add(key); try{return await fn();}finally{this.active.delete(key);}
  }
  private async fileHash(i:Identity,file:string):Promise<string>{
    const root=await this.paths.resolveExisting(i.workspace,i.worktreePath);
    const expected=path.resolve(root,file);
    const actual=await this.paths.resolveExisting(i.workspace,path.join(i.worktreePath,file));
    if(path.relative(expected,actual)!=='')throw new Error('DIRECT_GOAL_FILE_ALIAS_OR_ESCAPE');
    const info=await fs.lstat(expected);
    if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1)throw new Error('DIRECT_GOAL_REGULAR_FILE_REQUIRED');
    return (await this.files.read(i.workspace,path.join(i.worktreePath,file))).sha256;
  }
  private async lifecycleHash(i:Identity,file:string):Promise<string|null>{
    const root=await this.paths.resolveExisting(i.workspace,i.worktreePath);
    const expected=path.resolve(root,file);
    const parent=await this.paths.resolveExisting(i.workspace,path.join(i.worktreePath,path.dirname(file)));
    if(path.relative(path.dirname(expected),parent)!=='')throw new Error('DIRECT_GOAL_FILE_ALIAS_OR_ESCAPE');
    try{await fs.lstat(expected);}
    catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;}
    return this.fileHash(i,file);
  }
  // Bounded read-only batches retain sorted digest order and settle all reads
  // before returning an error. No hash is reused across action boundaries.
  private async manifestHashes<T>(files:readonly string[],read:(file:string)=>Promise<T>){
    const results:[string,T][]=[];
    for(let offset=0;offset<files.length;offset+=MANIFEST_READ_CONCURRENCY){
      const batch=files.slice(offset,offset+MANIFEST_READ_CONCURRENCY);
      const settled=await Promise.allSettled(batch.map(read));
      for(let j=0;j<settled.length;j++){
        const item=settled[j]!;
        if(item.status==='rejected')throw item.reason;
        results.push([batch[j]!,item.value]);
      }
    }
    return results;
  }
  private async snapshot(i:Identity,spec:DirectSpec,protectedHashes?:Record<string,string>){
    const items:Record<string,string|null>=Object.create(null);
    const files=[...spec.editableFiles,...spec.protectedFiles].sort();
    for(const [file,hash] of await this.manifestHashes(files,file=>this.fileHash(i,file)))items[file]=hash;
    for(const file of spec.protectedFiles)if(protectedHashes&&items[file]!==protectedHashes[file])throw new Error('DIRECT_GOAL_PROTECTED_FILE_CHANGED: '+file);
    const lifecycleHashes:Record<string,string|null>=Object.create(null);
    const lifecycle=(spec.fileLifecycle??[]).map(entry=>entry.file).sort();
    for(const [file,hash] of await this.manifestHashes(lifecycle,file=>this.lifecycleHash(i,file))){
      items[file]=hash;lifecycleHashes[file]=hash;
    }
    return {hash:digest(JSON.stringify(items)),protectedHashes:Object.fromEntries(spec.protectedFiles.map(f=>[f,items[f]!])),lifecycleHashes};
  }
  async start(sessionId:string,input:DirectSpec){
    const i=await this.identity(sessionId),spec=directSpec.parse(input);
    return this.exclusive(i,async()=>{
      const initial=await this.snapshot(i,spec);
      for(const entry of spec.fileLifecycle??[]){
        if((initial.lifecycleHashes[entry.file]===null)!==(entry.operation==='create'))
          throw new Error('DIRECT_GOAL_FILE_INITIAL_STATE: '+entry.file);
      }
      return this.store.update(i.principalId,i.sessionId,old=>{
        if(old)throw new Error('DIRECT_GOAL_SESSION_ALREADY_HAS_RUN: resume or create a new work session.');
        return {version:1,...i,runId:randomUUID(),spec,state:'active',revision:0,startedAt:now(),
          deadlineAt:new Date(Date.now()+spec.maxMinutes*60000).toISOString(),protectedHashes:initial.protectedHashes,
          actions:[],evidence:[],nextAction:'ChatGPT: inspect the approved files, implement or verify using direct goal tools.'};
      });
    });
  }
  async status(sessionId:string,turnId?:string){
    const session=await this.sessions.inspect(sessionId,true);
    const s=await this.store.get(session.principalId,sessionId);
    if(!s)return {run:null,executionMode:'chatgpt-direct',note:'No direct goal in this session.'};
    const key=JSON.stringify([session.principalId,sessionId]);
    const inFlight=this.active.has(key);
    let continuation=describeDirectContinuation(s,inFlight,Date.now(),turnId);
    let evidenceFreshness:'not-checked'|'current'|'stale'|'unavailable'='not-checked';
    // Status is read-only: report current readiness without silently changing durable evidence.
    if(s.state==='active'&&!inFlight&&!s.actions.some(a=>a.status==='pending')&&
      Date.now()<Date.parse(s.deadlineAt)&&(s.spec.leaseRequired||s.evidence.length||s.spec.fileLifecycle?.length)){
      try{
        const i=await this.identity(sessionId);
        this.check(s,i,s.runId);
        const snapshot=await this.snapshot(i,s.spec,s.protectedHashes);
        const latest=await this.store.get(session.principalId,sessionId);
        if(!latest||latest.revision!==s.revision||this.active.has(key))throw new Error('DIRECT_GOAL_STATUS_RACE');
        const evidence=s.evidence.filter(e=>e.snapshot===snapshot.hash);
        evidenceFreshness=evidence.length===s.evidence.length?'current':'stale';
        const pendingFiles=(s.spec.fileLifecycle??[]).filter(f=>(snapshot.lifecycleHashes[f.file]===null)===(f.operation==='create')).map(f=>f.file);
        continuation=describeDirectContinuation({...s,evidence},false,Date.now(),turnId,pendingFiles);
      }catch{
        evidenceFreshness='unavailable';
        continuation={...continuation,disposition:'hold',reason:'evidence-revalidation-unavailable',actionable:false,nextTool:null,args:null,
          scheduledHandoff:{decision:'review',reason:'evidence-revalidation-unavailable',resumeArgs:null,requiresFreshTurnId:false},
            instruction:'Inspect current worktree and protected files; re-read status before any mutation.'};
      }
    }
    return {run:s,executionMode:'chatgpt-direct',continuation,evidenceFreshness,
      interrupted:s.actions.some(a=>a.status==='pending')&&!this.active.has(JSON.stringify([session.principalId,sessionId])),
      deadlineReached:Date.now()>=Date.parse(s.deadlineAt),remainingActions:s.spec.maxActions-s.actions.length,
      note:'ChatGPT is the sole planner. No autonomous model invocation; continue in this turn or explicitly resume in a later turn.'};
  }
  private usable(s:DirectState){
    if(s.state!=='active')throw new Error('DIRECT_GOAL_NOT_ACTIVE: '+s.state);
    if(s.actions.some(a=>a.status==='pending'))throw new Error('DIRECT_GOAL_PENDING_ACTION: reconcile before resuming.');
    if(Date.now()>=Date.parse(s.deadlineAt)||s.actions.length>=s.spec.maxActions)throw new Error('DIRECT_GOAL_BUDGET_EXHAUSTED');
  }
  private async reserve(i:Identity,ref:GoalRef,kind:DirectAction['kind'],target:string,validate:(s:DirectState)=>void,rollbackCommit?:string){
    const actionId=randomUUID();
    const s=await this.store.update(i.principalId,i.sessionId,old=>{
      const v=this.check(old,i,ref.runId); this.assertRevision(v,ref);this.assertLease(v,ref);this.usable(v);validate(v);
      v.actions.push({id:actionId,kind,target,startedAt:now(),status:'pending',...(rollbackCommit?{rollbackCommit}:{})});v.revision++;
      return v;
    });
    return {s,actionId};
  }
  private async finish(i:Identity,ref:GoalRef,id:string,patch:Partial<DirectAction>,apply:(s:DirectState)=>void){
    return this.store.update(i.principalId,i.sessionId,old=>{
      const s=this.check(old,i,ref.runId),a=s.actions.find(x=>x.id===id);
      if(!a||a.status!=='pending')throw new Error('DIRECT_GOAL_ACTION_MISMATCH');
      Object.assign(a,patch,{endedAt:now()});apply(s);s.revision++;
      return s;
    });
  }
  async edit(ref:GoalRef,file:string,find:string,replace:string,expectedSha256:string){
    assertToolScope('fs_patch');
    const i=await this.identity(ref.sessionId);
    return this.exclusive(i,async()=>{
      const {s,actionId}=await this.reserve(i,ref,'edit',file,v=>{
        if(!v.spec.editableFiles.includes(file)&&!v.spec.fileLifecycle?.some(f=>f.file===file&&f.operation==='create'))throw new Error('DIRECT_GOAL_EDIT_NOT_APPROVED');
        if(!/^[a-f0-9]{64}$/.test(expectedSha256)||!find||find===replace)throw new Error('DIRECT_GOAL_INVALID_EDIT');
        // Invalidate before side effects so a crash cannot retain old acceptance.
        v.evidence=[];
      });
      try{
        await this.snapshot(i,s.spec,s.protectedHashes);
        const out=await this.files.patch(i.workspace,path.join(i.worktreePath,file),find,replace,1,expectedSha256);
        await this.snapshot(i,s.spec,s.protectedHashes);
        return await this.finish(i,ref,actionId,{status:'succeeded',detail:'Patched SHA256 '+out.sha256},v=>{
          v.evidence=[];v.nextAction='Run the approved verification criteria against the changed source.';
        });
      }catch(e){
        return this.finish(i,ref,actionId,{status:'uncertain',detail:concise(e)},v=>{
          v.evidence=[];v.state='interrupted';v.reason='Inspect file state after unsuccessful edit; no automatic replay.';
          v.nextAction='Inspect the worktree and explicitly acknowledge uncertain action before resuming.';
        });
      }
    });
  }
  async mutateFile(ref:GoalRef,file:string,operation:'create'|'delete',content?:string,expectedSha256?:string){
    assertToolScope('fs_write');
    const i=await this.identity(ref.sessionId);
    return this.exclusive(i,async()=>{
      const current=this.check(await this.store.get(i.principalId,i.sessionId),i,ref.runId);
      this.assertRevision(current,ref);this.assertLease(current,ref);this.usable(current);
      if(!current.spec.fileLifecycle?.some(f=>f.file===file&&f.operation===operation))
        throw new Error('DIRECT_GOAL_FILE_OPERATION_NOT_APPROVED');
      const initial=await this.snapshot(i,current.spec,current.protectedHashes);
      const existing=initial.lifecycleHashes[file];
      let rollbackCommit:string|undefined;
      if(operation==='create'){
        if(existing!==null||content===undefined||content.includes('\0')||Buffer.byteLength(content)>65536||expectedSha256!==undefined)
          throw new Error('DIRECT_GOAL_INVALID_CREATE');
      }else{
        if(content!==undefined||!expectedSha256||existing!==expectedSha256)throw new Error('DIRECT_GOAL_DELETE_HASH_MISMATCH');
        const rollback=await this.git.rollbackBlob(i.workspace,i.worktreePath,file);
        if(rollback.sha256!==existing)throw new Error('DIRECT_GOAL_DELETE_UNCOMMITTED_BYTES');
        rollbackCommit=rollback.commit;
      }
      const {s,actionId}=await this.reserve(i,ref,operation,file,v=>{v.evidence=[];},rollbackCommit);
      try{
        const before=await this.snapshot(i,s.spec,s.protectedHashes);
        if(before.hash!==initial.hash)throw new Error('DIRECT_GOAL_SNAPSHOT_CHANGED_BEFORE_FILE_OPERATION');
        if(operation==='create')await this.files.write(i.workspace,path.join(i.worktreePath,file),content!,false);
        else await this.files.removeIfUnchanged(i.workspace,path.join(i.worktreePath,file),expectedSha256!);
        const after=await this.snapshot(i,s.spec,s.protectedHashes);
        const expected=operation==='create'?digest(content!):null;
        if(after.lifecycleHashes[file]!==expected)throw new Error('DIRECT_GOAL_FILE_POSTCONDITION');
        return await this.finish(i,ref,actionId,{status:'succeeded',detail:operation==='create'?'Created SHA256 '+expected:'Removed; recoverable from Git commit '+rollbackCommit},v=>{
          v.nextAction='Verify remaining planned file changes and acceptance criteria.';
        });
      }catch(e){
        return this.finish(i,ref,actionId,{status:'uncertain',detail:concise(e)},v=>{
          v.evidence=[];v.state='interrupted';v.reason='File operation outcome uncertain; inspect before explicit reconciliation.';
          v.nextAction='Inspect the worktree; no automatic replay.';
        });
      }
    });
  }
  async verify(ref:GoalRef,criterionId:string){
    assertToolScope('engineering_workflow_run');
    const i=await this.identity(ref.sessionId);
    return this.exclusive(i,async()=>{
      // Kiểm tra bằng chứng trên source hiện tại trước khi chạy build.
      const current=this.check(await this.store.get(i.principalId,i.sessionId),i,ref.runId);
      this.assertRevision(current,ref);this.assertLease(current,ref);this.usable(current);
      const criterion=current.spec.criteria.find(c=>c.id===criterionId);
      if(!criterion)throw new Error('DIRECT_GOAL_CRITERION_UNKNOWN');
      const initial=await this.snapshot(i,current.spec,current.protectedHashes);
      const {s,actionId}=await this.reserve(i,ref,'verify',criterionId,v=>{
        if(!dependenciesSatisfied(criterion,v.evidence,initial.hash))
          throw new Error('DIRECT_GOAL_DEPENDENCY_UNVERIFIED: '+criterionId);
        const invalid=dependentClosure(v.spec.criteria,criterionId);
        v.evidence=v.evidence.filter(e=>!invalid.has(e.criterionId)&&e.snapshot===initial.hash);
      });
      try{
        const before=await this.snapshot(i,s.spec,s.protectedHashes);
        if(before.hash!==initial.hash)throw new Error('DIRECT_GOAL_SNAPSHOT_CHANGED_BEFORE_VERIFY');
        const out=await this.workflows.run(i.workspace,i.worktreePath,criterion.workflow,
          criterion.platformioEnvironment?{platformioEnvironment:criterion.platformioEnvironment}:{});
        const after=await this.snapshot(i,s.spec,s.protectedHashes);
        const id=(out.workflowRun as {id?:string}|undefined)?.id;
        if(!id)throw new Error('DIRECT_GOAL_WORKFLOW_EVIDENCE_MISSING');
        const record=await this.runs.get(id);
        if(record.principalId!==i.principalId||record.workSessionId!==i.sessionId||record.workspace!==i.workspace||
          record.projectPath!==i.worktreePath||record.workflow!==criterion.workflow||!record.endedAt||
          Date.parse(record.startedAt)<Date.parse(s.actions.at(-1)!.startedAt))throw new Error('DIRECT_GOAL_WORKFLOW_EVIDENCE_MISMATCH');
        const ok=out.status==='succeeded'&&record.status==='succeeded'&&before.hash===after.hash;
        const diagnostic=ok?undefined:describeDirectFailure(out.steps??out);
        const failure=ok?undefined:before.hash!==after.hash?'unknown':diagnostic!.kind;
        const detail=ok?'Typed workflow succeeded; approved manifest unchanged.':
          concise(before.hash!==after.hash?'Approved manifest changed during verification; inspect workflow evidence.':diagnostic!.detail);
        return await this.finish(i,ref,actionId,{status:ok?'succeeded':'failed',detail,workflowRunId:id,snapshot:after.hash,...(failure?{failure}:{})},v=>{
          // Hủy bằng chứng phụ thuộc khi kiểm thử lại tiêu chí tiền nhiệm.
          const invalid=dependentClosure(v.spec.criteria,criterionId);
          v.evidence=v.evidence.filter(e=>!invalid.has(e.criterionId)&&e.snapshot===after.hash);
          if(ok){v.evidence.push({criterionId,workflowRunId:id,snapshot:after.hash,actionId});v.nextAction='Verify remaining criteria or complete the goal.';}
          else if(failure==='source'){
            // Dừng vòng lặp khi cùng tiêu chí thất bại trên cùng snapshot đã nghiệm thu.
            const previous=v.actions.slice(0,-1).reverse().find(a=>a.kind==='verify'&&a.target===criterionId);
            if(previous?.status==='failed'&&previous.failure==='source'&&previous.snapshot===after.hash){
              v.state='blocked';v.reason='DIRECT_GOAL_NO_PROGRESS: unchanged source snapshot failed twice.';
              v.nextAction='Review the diagnostic and explicitly resume with a new repair plan; do not blindly repeat verification.';
            }else v.nextAction='ChatGPT: diagnose and edit approved source files, then verify again.';
          }
          else {v.state='blocked';v.reason='Verification '+failure+' failure; do not automatically edit source.';v.nextAction='Inspect the diagnostic and resolve the blocker explicitly.';}
        });
      }catch(e){
        return this.finish(i,ref,actionId,{status:'uncertain',detail:concise(e)},v=>{
          v.evidence=[];v.state='interrupted';v.reason='Verification outcome not established.';v.nextAction='Inspect evidence and explicitly resume; do not replay automatically.';
        });
      }
    });
  }
  async checkpoint(ref:GoalRef,nextAction:string,releaseLease=false,plan?:PlanRevision){
    if(plan!==undefined)assertToolScope('work_direct_goal_checkpoint');
    const i=await this.identity(ref.sessionId);
    return this.exclusive(i,async()=>this.store.update(i.principalId,i.sessionId,async old=>{
      const s=this.check(old,i,ref.runId);this.assertRevision(s,ref);this.assertLease(s,ref);this.usable(s);
      let target='context',detail:string|undefined;
      if(plan!==undefined){
        if(!s.spec.leaseRequired)throw new Error('DIRECT_GOAL_PLAN_LEASE_REQUIRED');
        const revised=reviseCriterionGraph(s.spec.criteria,plan);
        const spec=directSpec.parse({...s.spec,criteria:revised.criteria});
        const snapshot=await this.snapshot(i,s.spec,s.protectedHashes);
        const evidence=s.evidence.filter(e=>e.snapshot===snapshot.hash&&!revised.invalidated.has(e.criterionId));
        const pendingFiles=(s.spec.fileLifecycle??[]).filter(f=>(snapshot.lifecycleHashes[f.file]===null)===(f.operation==='create')).length;
        const minimum=1+spec.criteria.length-evidence.length+pendingFiles;
        this.assertLease(s,ref);this.usable(s);
        if(s.spec.maxActions-s.actions.length<minimum)throw new Error('DIRECT_GOAL_PLAN_BUDGET: insufficient remaining actions for acceptance.');
        target='plan-revision';
        detail=JSON.stringify({before:digest(JSON.stringify(s.spec.criteria)),after:digest(JSON.stringify(spec.criteria)),
          invalidated:s.evidence.length-evidence.length,minimumRemainingAfterRevision:minimum-1});
        s.spec=spec;s.evidence=evidence;
      }
      s.actions.push({id:randomUUID(),kind:'checkpoint',target,status:'succeeded',startedAt:now(),endedAt:now(),...(detail?{detail}:{})});
      s.nextAction=nextAction;if(releaseLease)delete s.turnLease;s.revision++;return s;
    }));
  }
  async pause(ref:GoalRef){
    const i=await this.identity(ref.sessionId);
    return this.exclusive(i,async()=>this.store.update(i.principalId,i.sessionId,old=>{
      const s=this.check(old,i,ref.runId);this.assertRevision(s,ref);this.assertLease(s,ref);this.usable(s);s.state='paused';delete s.turnLease;s.revision++;return s;
    }));
  }
  async resume(ref:GoalRef,acknowledgeUncertain=false){
    const i=await this.identity(ref.sessionId);
    return this.exclusive(i,async()=>this.store.update(i.principalId,i.sessionId,async old=>{
      const s=this.check(old,i,ref.runId);this.assertRevision(s,ref);
      if(s.state==='completed'||s.state==='budget-exhausted')throw new Error('DIRECT_GOAL_TERMINAL');
      if(Date.now()>=Date.parse(s.deadlineAt))throw new Error('DIRECT_GOAL_BUDGET_EXHAUSTED');
      const exhausted=s.actions.length>=s.spec.maxActions;
      if(exhausted&&(s.state!=='active'||!s.spec.criteria.every(c=>s.evidence.some(e=>e.criterionId===c.id))))
        throw new Error('DIRECT_GOAL_BUDGET_EXHAUSTED');
      this.claimLease(s,ref);
      if(s.actions.some(a=>a.status==='pending'||a.status==='uncertain')&&!acknowledgeUncertain)throw new Error('DIRECT_GOAL_ACKNOWLEDGEMENT_REQUIRED');
      const snapshot=await this.snapshot(i,s.spec,s.protectedHashes);
      const evidence=s.evidence.filter(e=>e.snapshot===snapshot.hash);
      // At the exact cap, resume may only enable completion, never further repair.
      const pendingFiles=(s.spec.fileLifecycle??[]).some(f=>(snapshot.lifecycleHashes[f.file]===null)===(f.operation==='create'));
      if(Date.now()>=Date.parse(s.deadlineAt)||(exhausted&&(pendingFiles||
        !s.spec.criteria.every(c=>evidence.some(e=>e.criterionId===c.id)))))
        throw new Error('DIRECT_GOAL_BUDGET_EXHAUSTED');
      for(const a of s.actions)if(a.status==='pending'){a.status='uncertain';a.endedAt=now();a.detail='Interrupted; explicitly acknowledged without replay.';}
      s.evidence=evidence;
      s.state='active';delete s.reason;s.revision++;return s;
    }));
  }
  async complete(ref:GoalRef){
    const i=await this.identity(ref.sessionId);
    return this.exclusive(i,async()=>this.store.update(i.principalId,i.sessionId,async old=>{
      const s=this.check(old,i,ref.runId);this.assertRevision(s,ref);this.assertLease(s,ref);
      if(s.state!=='active'||s.actions.some(a=>a.status==='pending'))throw new Error('DIRECT_GOAL_NOT_ACTIVE');
      if(Date.now()>=Date.parse(s.deadlineAt))throw new Error('DIRECT_GOAL_BUDGET_EXHAUSTED');
      const snapshot=await this.snapshot(i,s.spec,s.protectedHashes);
      for(const f of s.spec.fileLifecycle??[]){
        if((snapshot.lifecycleHashes[f.file]===null)===(f.operation==='create'))
          throw new Error('DIRECT_GOAL_FILE_LIFECYCLE_INCOMPLETE: '+f.file);
      }
      for(const c of s.spec.criteria){
        const e=s.evidence.find(e=>e.criterionId===c.id&&e.snapshot===snapshot.hash);
        if(!e)throw new Error('DIRECT_GOAL_ACCEPTANCE_MISSING_OR_STALE: '+c.id);
        const r=await this.runs.get(e.workflowRunId);
        if(r.status!=='succeeded'||r.principalId!==i.principalId||r.workSessionId!==i.sessionId||r.workspace!==i.workspace||
          r.projectPath!==i.worktreePath||r.workflow!==c.workflow||!r.endedAt)throw new Error('DIRECT_GOAL_ACCEPTANCE_INVALID: '+c.id);
      }
      s.state='completed';delete s.turnLease;s.nextAction='Report scoped verification evidence; semantic acceptance remains a ChatGPT review.';s.revision++;return s;
    }));
  }
}
