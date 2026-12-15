import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { DirectGoalController } from '../src/direct-goal-controller.js';
import { DirectGoalStore, directSpec, type DirectSpec } from '../src/direct-goal-store.js';
import { classifyDirectFailure } from '../src/direct-goal-failure.js';
import { requiredScopeForTool } from '../src/security/request-principal.js';

const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
async function fixture(t:test.TestContext,leaseRequired?:true,criteria:DirectSpec['criteria']=[{id:'build',description:'Immutable assertions',workflow:'firmware.build'}],fileLifecycle?:DirectSpec['fileLifecycle'],maxActions=8,extraFiles=0){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'direct-goal-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const repo=path.join(root,'repo'),wt=path.join(root,'wt');
  await fs.mkdir(repo);await fs.mkdir(wt);
  await fs.writeFile(path.join(wt,'source.c'),'bad');
  await fs.writeFile(path.join(wt,'test.c'),'assertion');
  if(fileLifecycle?.some(f=>f.operation==='delete'))await fs.writeFile(path.join(wt,'obsolete.c'),'committed');
  const extra=Array.from({length:extraFiles},(_,i)=>'extra-'+i+'.c');
  for(const file of extra)await fs.writeFile(path.join(wt,file),'assertion');
  let readHook:()=>Promise<void>=async()=>{};
  const sessionId=randomUUID(), principalId='owner';
  const store=new DirectGoalStore(path.join(root,'state'));
  const records=new Map<string,any>();
  let failure:unknown={error:'static assertion failed: HIGH_LIMIT'};
  const sessions={inspect:async(id:string)=>{if(id!==sessionId)throw new Error('not owned');return {principalId};}};
  const trees={status:async()=>({workspace:'w',repoPath:'repo',worktreePath:'wt'})};
  const paths={resolveExisting:async(_w:string,p:string)=>fs.realpath(path.resolve(root,p))};
  const files={
    read:async(_w:string,p:string)=>{await readHook();const content=await fs.readFile(path.resolve(root,p),'utf8');return {content,sha256:sha(content),bytes:content.length};},
    write:async(_w:string,p:string,content:string,overwrite:boolean)=>{
      assert.equal(overwrite,false);await fs.writeFile(path.resolve(root,p),content,{flag:'wx'});
      return {bytes:Buffer.byteLength(content),sha256:sha(content)};
    },
    removeIfUnchanged:async(_w:string,p:string,expected:string)=>{
      const f=path.resolve(root,p);assert.equal(sha(await fs.readFile(f,'utf8')),expected);
      await fs.unlink(f);return {sha256:expected};
    },
    patch:async(_w:string,p:string,find:string,replace:string,n:number,expected:string)=>{
      const f=path.resolve(root,p),current=await fs.readFile(f,'utf8');assert.equal(sha(current),expected);assert.equal(current.split(find).length-1,n);
      const next=current.replace(find,replace);await fs.writeFile(f,next);return {replacements:n,sha256:sha(next)};
    }
  };
  let workflowHook:()=>Promise<void>=async()=>{};
  const workflows={run:async(w:string,p:string,workflow:string)=>{
    await workflowHook();
    const start=new Date().toISOString();
    const good=(await fs.readFile(path.join(wt,'source.c'),'utf8'))==='good';
    const id=randomUUID(),status=good?'succeeded':'failed';
    const r={id,principalId,workSessionId:sessionId,workspace:w,projectPath:p,workflow,status,startedAt:start,endedAt:new Date().toISOString()};
    records.set(id,r);return {status,workflowRun:r,steps:good?[]:[failure]};
  }};
  const runs={get:async(id:string)=>{const r=records.get(id);if(!r)throw new Error('missing');return r;}};
  const git={rollbackBlob:async()=>({commit:'a'.repeat(40),sha256:sha('committed')})};
  const make=()=>new DirectGoalController(store,sessions as any,trees as any,paths,files,workflows,runs,git);
  const goal=make(),spec=directSpec.parse({objective:'Fix clamp',editableFiles:['source.c'],protectedFiles:['test.c',...extra],criteria,maxActions,maxMinutes:5,leaseRequired,fileLifecycle});
  const start=await goal.start(sessionId,spec);
  return {setReadHook:(hook:()=>Promise<void>)=>{readHook=hook;},goal,store,make,ref:{sessionId,runId:start.runId},start,wt,records,setFailure:(v:unknown)=>{failure=v;},setWorkflowHook:(hook:()=>Promise<void>)=>{workflowHook=hook;}};
}

test('direct loop records real action boundaries, source failure, exact edit and evidence-gated completion',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.goal.complete(f.ref),/ACCEPTANCE_MISSING/);
  let s=await f.goal.verify(f.ref,'build');
  assert.equal(s.actions[0]?.failure,'source');assert.equal(s.state,'active');
  s=await f.goal.edit(f.ref,'source.c','bad','good',sha('bad'));
  assert.equal(s.actions[1]?.status,'succeeded');
  s=await f.goal.verify(f.ref,'build');assert.equal(s.evidence.length,1);
  const done=await f.goal.complete(f.ref);
  assert.equal(done.state,'completed');assert.equal(done.actions.length,3);
  assert.equal(done.actions[0]?.status,'failed');assert.equal(done.actions[2]?.status,'succeeded');
  assert.equal(await fs.readFile(path.join(f.wt,'test.c'),'utf8'),'assertion');
  assert.equal((await f.make().status(f.ref.sessionId)).run?.state,'completed');
});

test('environment failure blocks and cannot dispatch a repair, all tool scopes registered',async t=>{
  const f=await fixture(t);f.setFailure({error:'PlatformIO Core CLI is unavailable.'});
  const s=await f.goal.verify(f.ref,'build');assert.equal(s.state,'blocked');assert.equal(s.actions[0]?.failure,'environment');
  await assert.rejects(f.goal.edit(f.ref,'source.c','bad','good',sha('bad')),/NOT_ACTIVE/);
  for(const name of ['start','status','edit','file','verify','checkpoint','pause','resume','complete'])assert.ok(requiredScopeForTool('work_direct_goal_'+name));
});

test('stale evidence and protected file changes refuse completion',async t=>{
  const f=await fixture(t);
  await f.goal.edit(f.ref,'source.c','bad','good',sha('bad'));await f.goal.verify(f.ref,'build');
  await fs.writeFile(path.join(f.wt,'source.c'),'external');
  await assert.rejects(f.goal.complete(f.ref),/ACCEPTANCE_MISSING_OR_STALE/);
  await fs.writeFile(path.join(f.wt,'test.c'),'weakened');
  await assert.rejects(f.goal.complete(f.ref),/PROTECTED_FILE_CHANGED/);
});
test('pause/resume preserves run, deadline, actions and rejects foreign session',async t=>{
  const f=await fixture(t);await f.goal.checkpoint(f.ref,'inspect');await f.goal.pause(f.ref);
  const s=await f.make().resume(f.ref);assert.equal(s.runId,f.start.runId);assert.equal(s.deadlineAt,f.start.deadlineAt);assert.equal(s.actions.length,1);
  await assert.rejects(f.goal.status(randomUUID()),/not owned/);
  await assert.rejects(f.goal.edit(f.ref,'test.c','assertion','x',sha('assertion')),/EDIT_NOT_APPROVED/);
});
test('crash-reserved action requires explicit acknowledgement, never replay',async t=>{
  const f=await fixture(t);
  await f.store.update('owner',f.ref.sessionId,old=>({...old!,revision:old!.revision+1,actions:[{id:randomUUID(),kind:'edit',target:'source.c',startedAt:new Date().toISOString(),status:'pending'}]}));
  const restarted=f.make();assert.equal((await restarted.status(f.ref.sessionId)).interrupted,true);
  await assert.rejects(restarted.resume(f.ref),/ACKNOWLEDGEMENT_REQUIRED/);
  const s=await restarted.resume(f.ref,true);assert.equal(s.actions[0]?.status,'uncertain');assert.equal(await fs.readFile(path.join(f.wt,'source.c'),'utf8'),'bad');
});
test('budget prevents additional actions; unknown diagnostic fails closed',async t=>{
  const f=await fixture(t);
  for(let n=0;n<8;n++)await f.goal.checkpoint(f.ref,'next');
  await assert.rejects(f.goal.checkpoint(f.ref,'next'),/BUDGET_EXHAUSTED/);
  assert.equal(classifyDirectFailure({error:'exit code 1'}),'unknown');
  assert.equal(classifyDirectFailure({error:'permission denied'}),'policy');
});
test('manifest rejects traversal and duplicate protected/editable files',()=>{
  const v={objective:'x',editableFiles:['../outside'],protectedFiles:['test.c'],criteria:[{id:'b',description:'test',workflow:'firmware.build'}]};
  assert.equal(directSpec.safeParse(v).success,false);
  assert.equal(directSpec.safeParse({...v,editableFiles:['TEST.C']}).success,false);
});

// A read-only owner-local view must never return goal source or diagnostic payload.
test('owner monitor returns bounded summary and handles missing store',async t=>{
  const {directGoalOwnerSummary}=await import('../src/direct-goal-owner-summary.js');
  const f=await fixture(t);
  await f.goal.verify(f.ref,'build');
  const root=path.join(path.dirname(f.wt),'state');
  const summary=await directGoalOwnerSummary(root);
  assert.equal(summary.goals.length,1);
  assert.equal(summary.goals[0]?.lastFailure,'source');
  assert.equal(summary.goals[0]?.actions,1);
  assert.equal('detail' in summary.goals[0]!,false);
  assert.equal((await directGoalOwnerSummary(path.join(root,'absent'))).goals.length,0);
});
test('scope checks reject read-only principal for edit and verify before side effects',async t=>{
  const {runAsPrincipal}=await import('../src/security/request-principal.js');
  const f=await fixture(t);
  await runAsPrincipal({id:'owner',type:'test',scopes:['workstation.read'],authenticated:true},async()=>{
    await assert.rejects(f.goal.edit(f.ref,'source.c','bad','good',sha('bad')),/workstation.write/);
    await assert.rejects(f.goal.verify(f.ref,'build'),/workstation.execute/);
  });
  assert.equal((await f.goal.status(f.ref.sessionId)).run?.actions.length,0);
});

test('repeating an unchanged failing source snapshot blocks instead of looping',async t=>{
  const f=await fixture(t);
  assert.equal((await f.goal.verify(f.ref,'build')).state,'active');
  const s=await f.goal.verify(f.ref,'build');
  assert.equal(s.state,'blocked');assert.match(s.reason??'',/NO_PROGRESS/);
  assert.equal(s.actions.length,2);
  await assert.rejects(f.goal.verify(f.ref,'build'),/NOT_ACTIVE/);
});

test('reject portable path aliases, control characters and prototype keys',()=>{
  const base={objective:'x',protectedFiles:['test.c'],criteria:[{id:'b',description:'test',workflow:'firmware.build'}]};
  for(const file of ['aux.txt','dir/CON','dir/LPT1.h','dir/<x>','dir/constructor','dir/abc\n.c','dir/e\u0301.c'])
    assert.equal(directSpec.safeParse({...base,editableFiles:[file]}).success,false,file);
});

test('continuation closes the client feedback loop and rejects a stale revision',async t=>{
  const f=await fixture(t);
  const initial=await f.goal.status(f.ref.sessionId);
  assert.equal(initial.continuation?.disposition,'verify');
  assert.equal(initial.continuation?.trigger.serverStartsModelTurn,false);
  assert.equal(initial.continuation?.args?.expectedRevision,0);
  const failed=await f.goal.verify({...f.ref,expectedRevision:0},'build');
  const repair=await f.goal.status(f.ref.sessionId);
  assert.equal(repair.continuation?.disposition,'repair');
  assert.equal(repair.continuation?.nextTool,null);
  await assert.rejects(f.goal.edit({...f.ref,expectedRevision:0},'source.c','bad','good',sha('bad')),/STALE_REVISION/);
  assert.equal(await fs.readFile(path.join(f.wt,'source.c'),'utf8'),'bad');
  const edit=await f.goal.edit({...f.ref,expectedRevision:failed.revision},'source.c','bad','good',sha('bad'));
  const passed=await f.goal.verify({...f.ref,expectedRevision:edit.revision},'build');
  assert.equal((await f.goal.status(f.ref.sessionId)).continuation?.disposition,'complete');
  await assert.rejects(f.goal.complete({...f.ref,expectedRevision:edit.revision}),/STALE_REVISION/);
  await f.goal.complete({...f.ref,expectedRevision:passed.revision});
  assert.equal((await f.make().status(f.ref.sessionId)).continuation?.disposition,'stop');
});
test('continuation does not replay paused, blocked, pending or exhausted goals',async t=>{
  const f=await fixture(t);
  const {describeDirectContinuation}=await import('../src/direct-goal-continuation.js');
  for(const state of ['paused','blocked','interrupted'] as const){
    const decision=describeDirectContinuation({...f.start,state});
    assert.equal(decision.disposition,'hold');assert.equal(decision.nextTool,null);
  }
  assert.equal(describeDirectContinuation(f.start,true).disposition,'hold');
  assert.equal(describeDirectContinuation(f.start,false,Date.parse(f.start.deadlineAt)).reason,'deadline-reached');
  const pending={...f.start,actions:[{id:randomUUID(),kind:'edit' as const,target:'source.c',startedAt:new Date().toISOString(),status:'pending' as const}]};
  assert.equal(describeDirectContinuation(pending).reason,'reconcile-pending-action');
  assert.equal(describeDirectContinuation({...f.start,spec:{...f.start.spec,maxActions:1},actions:[{...pending.actions[0]!,status:'succeeded'}]}).reason,'action-budget-exhausted');
});

test('leased turn handoff rejects competing and stale clients, preserves original budget',async t=>{
  const f=await fixture(t,true),a=randomUUID(),b=randomUUID();
  assert.equal((await f.goal.status(f.ref.sessionId)).continuation?.reason,'turn-lease-required');
  await assert.rejects(f.goal.verify(f.ref,'build'),/REVISION_REQUIRED/);
  await assert.rejects(f.goal.verify({...f.ref,expectedRevision:0,turnId:a},'build'),/TURN_LEASE_REQUIRED/);
  const first=await f.goal.resume({...f.ref,expectedRevision:0,turnId:a});
  assert.equal(first.turnLease?.holder,a);
  assert.equal((await f.goal.status(f.ref.sessionId,a)).continuation?.disposition,'verify');
  assert.equal((await f.goal.status(f.ref.sessionId,b)).continuation?.reason,'turn-lease-held');
  await assert.rejects(f.goal.resume({...f.ref,expectedRevision:first.revision,turnId:b}),/TURN_LEASE_HELD/);
  await assert.rejects(f.goal.verify({...f.ref,expectedRevision:first.revision,turnId:b},'build'),/TURN_LEASE_REQUIRED/);
  const fail=await f.goal.verify({...f.ref,expectedRevision:first.revision,turnId:a},'build');
  const handoff=await f.goal.checkpoint({...f.ref,expectedRevision:fail.revision,turnId:a},'repair upper branch',true);
  assert.equal(handoff.turnLease,undefined);
  const resumed=await f.make().resume({...f.ref,expectedRevision:handoff.revision,turnId:b});
  assert.equal(resumed.turnLease?.holder,b);assert.equal(resumed.deadlineAt,f.start.deadlineAt);
  assert.equal(resumed.actions.length,2);
  await assert.rejects(f.goal.edit({...f.ref,expectedRevision:resumed.revision,turnId:a},'source.c','bad','good',sha('bad')),/TURN_LEASE_REQUIRED/);
  const edited=await f.goal.edit({...f.ref,expectedRevision:resumed.revision,turnId:b},'source.c','bad','good',sha('bad'));
  const passed=await f.goal.verify({...f.ref,expectedRevision:edited.revision,turnId:b},'build');
  const done=await f.goal.complete({...f.ref,expectedRevision:passed.revision,turnId:b});
  assert.equal(done.state,'completed');assert.equal(done.turnLease,undefined);assert.equal(done.actions.length,4);
});

test('expired lease cannot replay a pending action; new turn must explicitly reconcile',async t=>{
  const f=await fixture(t,true),a=randomUUID(),b=randomUUID();
  const start=await f.goal.resume({...f.ref,expectedRevision:0,turnId:a});
  const pending=await f.store.update('owner',f.ref.sessionId,old=>({...old!,revision:old!.revision+1,
    turnLease:{holder:a,expiresAt:old!.startedAt},actions:[{id:randomUUID(),kind:'edit',target:'source.c',startedAt:old!.startedAt,status:'pending'}]}));
  const restarted=f.make();
  assert.equal((await restarted.status(f.ref.sessionId,b)).continuation?.reason,'reconcile-pending-action');
  await assert.rejects(restarted.resume({...f.ref,expectedRevision:pending.revision,turnId:b}),/ACKNOWLEDGEMENT_REQUIRED/);
  assert.equal((await restarted.status(f.ref.sessionId)).run?.turnLease?.holder,a);
  const reconciled=await restarted.resume({...f.ref,expectedRevision:pending.revision,turnId:b},true);
  assert.equal(reconciled.actions[0]?.status,'uncertain');assert.equal(reconciled.turnLease?.holder,b);
  assert.equal(await fs.readFile(path.join(f.wt,'source.c'),'utf8'),'bad');
  assert.equal(reconciled.deadlineAt,start.deadlineAt);
});
test('DAG rejects cycles, duplicate dependencies and unknown prerequisites',()=>{
  const base={objective:'Graph',editableFiles:['source.c'],protectedFiles:['test.c']};
  const a={id:'a',description:'a',workflow:'firmware.build'};
  const b={id:'b',description:'b',workflow:'firmware.build'};
  for(const criteria of [
    [{...a,dependsOn:['a']}],
    [{...a,dependsOn:['b']},{...b,dependsOn:['a']}],
    [{...a,dependsOn:['absent']}],
    [{...a,dependsOn:['b','b']},b]
  ])assert.equal(directSpec.safeParse({...base,criteria}).success,false);
  assert.equal(directSpec.safeParse({...base,criteria:[{...a,dependsOn:['b']},b]}).success,true);
});

test('DAG selects ready prerequisite and invalidates downstream evidence on re-verification',async t=>{
  const criteria=[
    {id:'deploy-check',description:'Final check',workflow:'firmware.build',dependsOn:['test']},
    {id:'test',description:'Test',workflow:'firmware.build',dependsOn:['build']},
    {id:'build',description:'Build',workflow:'firmware.build'}
  ] as const;
  const f=await fixture(t,undefined,criteria.map(c=>({...c,dependsOn:'dependsOn' in c?[...c.dependsOn]:undefined})));
  assert.equal((await f.goal.status(f.ref.sessionId)).continuation?.args?.criterionId,'build');
  await assert.rejects(f.goal.verify(f.ref,'test'),/DEPENDENCY_UNVERIFIED/);
  assert.equal((await f.goal.status(f.ref.sessionId)).run?.actions.length,0);
  assert.equal(f.records.size,0);
  await f.goal.edit(f.ref,'source.c','bad','good',sha('bad'));
  await f.goal.verify(f.ref,'build');
  assert.equal((await f.goal.status(f.ref.sessionId)).continuation?.args?.criterionId,'test');
  await f.goal.verify(f.ref,'test');
  await f.goal.verify(f.ref,'deploy-check');
  const again=await f.goal.verify(f.ref,'build');
  assert.deepEqual(again.evidence.map(e=>e.criterionId),['build']);
  await assert.rejects(f.goal.complete(f.ref),/ACCEPTANCE_MISSING/);
  await f.goal.verify(f.ref,'test');
  await f.goal.verify(f.ref,'deploy-check');
  assert.equal((await f.goal.complete(f.ref)).state,'completed');
});

test('DAG refuses stale prerequisite before consuming an action or invoking workflow',async t=>{
  const f=await fixture(t,undefined,[
    {id:'build',description:'Build',workflow:'firmware.build'},
    {id:'test',description:'Test',workflow:'firmware.build',dependsOn:['build']}
  ]);
  await f.goal.edit(f.ref,'source.c','bad','good',sha('bad'));
  await f.goal.verify(f.ref,'build');
  await fs.writeFile(path.join(f.wt,'source.c'),'changed outside the goal');
  const status=await f.goal.status(f.ref.sessionId);
  assert.equal(status.evidenceFreshness,'stale');
  assert.equal(status.continuation?.args?.criterionId,'build');
  const before=status.run!;
  await assert.rejects(f.goal.verify(f.ref,'test'),/DEPENDENCY_UNVERIFIED/);
  const after=(await f.goal.status(f.ref.sessionId)).run!;
  assert.equal(before.actions.length,after.actions.length);
  assert.equal(f.records.size,1);
  const resumed=await f.goal.resume(f.ref);
  assert.equal(resumed.evidence.length,0);
  assert.equal((await f.goal.status(f.ref.sessionId)).continuation?.args?.criterionId,'build');
});

test('prerequisite reservation invalidates dependent evidence before workflow side effects',async t=>{
  const f=await fixture(t,undefined,[
    {id:'build',description:'Build',workflow:'firmware.build'},
    {id:'test',description:'Test',workflow:'firmware.build',dependsOn:['build']}
  ]);
  await f.goal.edit(f.ref,'source.c','bad','good',sha('bad'));
  await f.goal.verify(f.ref,'build');
  await f.goal.verify(f.ref,'test');
  let entered!:()=>void, release!:()=>void;
  const started=new Promise<void>(r=>{entered=r;});
  const gate=new Promise<void>(r=>{release=r;});
  f.setWorkflowHook(async()=>{entered();await gate;});
  const verification=f.goal.verify(f.ref,'build');
  await started;
  try{
    const pending=await f.goal.status(f.ref.sessionId);
    assert.equal(pending.run?.actions.at(-1)?.status,'pending');
    assert.equal(pending.run?.evidence.length,0);
    assert.equal(pending.continuation?.disposition,'hold');
    await assert.rejects(f.goal.complete(f.ref),/ACTION_ACTIVE/);
  }finally{release();}
  const result=await verification;
  assert.deepEqual(result.evidence.map(e=>e.criterionId),['build']);
});
test('file lifecycle limits create and delete to explicit manifest, durable rollback and current bytes',async t=>{
  const f=await fixture(t,undefined,undefined,[{file:'new.c',operation:'create'},{file:'obsolete.c',operation:'delete'}]);
  assert.equal((await f.goal.status(f.ref.sessionId)).continuation?.reason,'approved-file-lifecycle-pending');
  await assert.rejects(f.goal.mutateFile(f.ref,'test.c','delete',undefined,sha('assertion')),/NOT_APPROVED/);
  await assert.rejects(f.goal.mutateFile(f.ref,'new.c','create','bad\0data'),/INVALID_CREATE/);
  await f.goal.edit(f.ref,'source.c','bad','good',sha('bad'));
  await f.goal.verify(f.ref,'build');
  await assert.rejects(f.goal.complete(f.ref),/FILE_LIFECYCLE_INCOMPLETE/);
  await fs.writeFile(path.join(f.wt,'obsolete.c'),'modified');
  await assert.rejects(f.goal.mutateFile(f.ref,'obsolete.c','delete',undefined,sha('modified')),/UNCOMMITTED_BYTES/);
  await fs.writeFile(path.join(f.wt,'obsolete.c'),'committed');
  const created=await f.goal.mutateFile(f.ref,'new.c','create','new content');
  assert.equal(created.actions.at(-1)?.kind,'create');
  assert.equal(created.evidence.length,0);
  await assert.rejects(f.goal.mutateFile(f.ref,'new.c','create','overwrite'),/INVALID_CREATE/);
  const removed=await f.goal.mutateFile(f.ref,'obsolete.c','delete',undefined,sha('committed'));
  assert.equal(removed.actions.at(-1)?.rollbackCommit,'a'.repeat(40));
  assert.equal(await fs.readFile(path.join(f.wt,'new.c'),'utf8'),'new content');
  await assert.rejects(fs.access(path.join(f.wt,'obsolete.c')));
  await f.goal.verify(f.ref,'build');
  assert.equal((await f.goal.complete(f.ref)).state,'completed');
});

test('file lifecycle rejects aliases and conflicting approved paths',()=>{
  const base={objective:'create',editableFiles:[],protectedFiles:['test.c'],criteria:[{id:'b',description:'b',workflow:'firmware.build'}]};
  assert.equal(directSpec.safeParse(base).success,false);
  assert.equal(directSpec.safeParse({...base,fileLifecycle:[{file:'new.c',operation:'create'}]}).success,true);
  assert.equal(directSpec.safeParse({...base,fileLifecycle:[{file:'test.c',operation:'delete'}]}).success,false);
  assert.equal(directSpec.safeParse({...base,fileLifecycle:[{file:'new.c',operation:'create'},{file:'new.c/child',operation:'create'}]}).success,false);
});
test('hybrid fallback can complete at exact action cap after checkpoint releases lease',async t=>{
  const f=await fixture(t,true,undefined,undefined,3),a=randomUUID(),b=randomUUID();
  let s=await f.goal.resume({...f.ref,turnId:a,expectedRevision:0});
  s=await f.goal.edit({...f.ref,turnId:a,expectedRevision:s.revision},'source.c','bad','good',sha('bad'));
  s=await f.goal.verify({...f.ref,turnId:a,expectedRevision:s.revision},'build');
  s=await f.goal.checkpoint({...f.ref,turnId:a,expectedRevision:s.revision},'Complete on next turn',true);
  assert.equal(s.actions.length,3);
  const read=await f.make().status(f.ref.sessionId);
  assert.equal(read.continuation?.scheduledHandoff.decision,'resume');
  assert.equal(read.remainingActions,0);
  const next=await f.make().resume({...f.ref,turnId:b,expectedRevision:s.revision});
  const done=await f.make().complete({...f.ref,turnId:b,expectedRevision:next.revision});
  assert.equal(done.state,'completed');assert.equal(done.actions.length,3);assert.equal(done.deadlineAt,f.start.deadlineAt);
});

test('hybrid fallback refuses exhausted resume if current evidence is stale',async t=>{
  const f=await fixture(t,true,undefined,undefined,3),a=randomUUID(),b=randomUUID();
  let s=await f.goal.resume({...f.ref,turnId:a,expectedRevision:0});
  s=await f.goal.edit({...f.ref,turnId:a,expectedRevision:s.revision},'source.c','bad','good',sha('bad'));
  s=await f.goal.verify({...f.ref,turnId:a,expectedRevision:s.revision},'build');
  s=await f.goal.checkpoint({...f.ref,turnId:a,expectedRevision:s.revision},'Complete on next turn',true);
  await fs.writeFile(path.join(f.wt,'source.c'),'external mutation');
  const read=await f.make().status(f.ref.sessionId);
  assert.equal(read.continuation?.scheduledHandoff.decision,'stop');
  assert.equal(read.evidenceFreshness,'stale');
  await assert.rejects(f.make().resume({...f.ref,turnId:b,expectedRevision:s.revision}),/BUDGET_EXHAUSTED/);
  const after=await f.make().status(f.ref.sessionId);
  assert.equal(after.run?.revision,s.revision);assert.equal(after.run?.turnLease,undefined);
});

test('hybrid fallback refuses exhausted resume with missing approved lifecycle action despite fresh evidence',async t=>{
  const f=await fixture(t,true,undefined,[{file:'new.c',operation:'create'}],3),a=randomUUID(),b=randomUUID();
  let s=await f.goal.resume({...f.ref,turnId:a,expectedRevision:0});
  s=await f.goal.edit({...f.ref,turnId:a,expectedRevision:s.revision},'source.c','bad','good',sha('bad'));
  s=await f.goal.verify({...f.ref,turnId:a,expectedRevision:s.revision},'build');
  s=await f.goal.checkpoint({...f.ref,turnId:a,expectedRevision:s.revision},'Missing create',true);
  const read=await f.make().status(f.ref.sessionId);
  assert.equal(read.evidenceFreshness,'current');assert.deepEqual(read.continuation?.pendingFiles,['new.c']);
  assert.equal(read.continuation?.scheduledHandoff.decision,'stop');
  await assert.rejects(f.make().resume({...f.ref,turnId:b,expectedRevision:s.revision}),/BUDGET_EXHAUSTED/);
  assert.equal((await f.make().status(f.ref.sessionId)).run?.revision,s.revision);
});

test('hybrid fallback validates protected manifest even before first evidence',async t=>{
  const f=await fixture(t,true);
  await fs.writeFile(path.join(f.wt,'test.c'),'weakened');
  const s=await f.make().status(f.ref.sessionId);
  assert.equal(s.evidenceFreshness,'unavailable');
  assert.equal(s.continuation?.scheduledHandoff.decision,'review');
  assert.equal(s.continuation?.scheduledHandoff.resumeArgs,null);
  assert.equal(s.run?.revision,0);
});

test('direct diagnostics ignore successful steps and passing test titles',()=>{
  const output=[
    {id:'first',status:'succeeded',result:{stderr:'permission denied'}},
    {id:'node.test',status:'failed',error:'Node script exited with code 1.',result:{
      stdout:'✔ permission denied is rejected\n✔ interlock prevents concurrent writes\n✖ clamp upper bound\nAssertionError [ERR_ASSERTION]: 0 !== 100',
      stderr:'',timedOut:false}}
  ];
  assert.equal(classifyDirectFailure(output),'source');
});

test('direct diagnostics prioritize typed timeout and actual stderr over large stdout',()=>{
  const output=[{id:'build',status:'failed',result:{result:{stdout:'x'.repeat(300000),stderr:'permission denied',timedOut:false}}}];
  assert.equal(classifyDirectFailure(output),'policy');
  const timeout=[{id:'build',status:'failed',result:{result:{stdout:'x'.repeat(300000),stderr:'AssertionError: late output',timedOut:true}}}];
  assert.equal(classifyDirectFailure(timeout),'environment');
});

test('direct diagnostics do not treat paths, command arguments or passing titles as errors',()=>{
  assert.equal(classifyDirectFailure([{status:'failed',error:'exit code 1',result:{cwd:'/project/interlock',args:['permission denied'],stdout:'✔ static assertion failed is detected\n✔ policy denied on invalid lease'}}]),'unknown');
});

test('direct verification persists bounded actual diagnostic instead of verbose command envelope',async t=>{
  const f=await fixture(t);
  f.setFailure({status:'failed',error:'Build exited with code 1.',result:{stdout:'normal build output\n'.repeat(20000),stderr:'src/app.c:17: error: undeclared variable\npassword=example-only-secret',timedOut:false}});
  const s=await f.goal.verify(f.ref,'build');
  const a=s.actions.at(-1)!;
  assert.equal(a.failure,'source');
  assert.match(a.detail??'',/src\/app\.c:17: error: undeclared variable/);
  assert.doesNotMatch(a.detail??'',/example-only-secret|normal build output/);
  assert.ok((a.detail??'').length<=2048);
});

test('owner monitor reports bounded recorded handoff summaries without dispatch arguments',async t=>{
  const {directGoalOwnerSummary}=await import('../src/direct-goal-owner-summary.js');
  const f=await fixture(t,true);
  const root=path.join(path.dirname(f.wt),'state');
  const before=await f.store.get('owner',f.ref.sessionId);
  let view=await directGoalOwnerSummary(root);
  assert.equal(view.goals[0]?.handoffDecision,'resume');
  assert.equal(view.goals[0]?.remainingActions,8);
  assert.equal(view.counts.resume,1);
  assert.equal(view.goals[0]?.leaseActive,false);
  assert.equal(view.goals[0]?.evidenceFreshness,'not-checked');
  assert.equal('resumeArgs' in view.goals[0]!,false);
  assert.deepEqual(await f.store.get('owner',f.ref.sessionId),before);
  const turnId=randomUUID();
  await f.goal.resume({...f.ref,expectedRevision:0,turnId});
  view=await directGoalOwnerSummary(root);
  assert.equal(view.goals[0]?.handoffDecision,'wait');
  assert.equal(view.goals[0]?.leaseActive,true);
  assert.equal(view.counts.wait,1);
  assert.ok(!JSON.stringify(view).includes(turnId));
  await f.store.update('owner',f.ref.sessionId,old=>({...old!,revision:old!.revision+1,state:'paused',turnLease:undefined}));
  view=await directGoalOwnerSummary(root);
  assert.equal(view.counts.review,1);
  assert.equal(view.goals[0]?.handoffReason,'paused');
  await f.store.update('owner',f.ref.sessionId,old=>({...old!,revision:old!.revision+1,state:'active',deadlineAt:old!.startedAt}));
  view=await directGoalOwnerSummary(root);
  assert.equal(view.counts.stop,1);
  assert.equal(view.goals[0]?.handoffReason,'deadline-reached');
});

test('dynamic plan reorders approved criteria and strengthens dependencies with scoped evidence invalidation',async t=>{
  const criteria:DirectSpec['criteria']=[
    {id:'base',description:'Base',workflow:'firmware.build'},
    {id:'extra',description:'Extra',workflow:'firmware.build'},
    {id:'final',description:'Final',workflow:'firmware.build',dependsOn:['base']}];
  const f=await fixture(t,true,criteria,undefined,12),turnId=randomUUID();
  let s=await f.goal.resume({...f.ref,turnId,expectedRevision:0});
  s=await f.goal.edit({...f.ref,turnId,expectedRevision:s.revision},'source.c','bad','good',sha('bad'));
  for(const id of ['base','extra','final'])s=await f.goal.verify({...f.ref,turnId,expectedRevision:s.revision},id);
  const before=s;
  s=await f.goal.checkpoint({...f.ref,turnId,expectedRevision:s.revision},'Prioritize final after extra',false,
    {order:['extra','base','final'],addDependencies:[{criterionId:'base',dependsOn:'extra'}]});
  assert.deepEqual(s.spec.criteria.map(c=>c.id),['extra','base','final']);
  assert.deepEqual(s.spec.criteria.find(c=>c.id==='base')?.dependsOn,['extra']);
  assert.deepEqual(s.evidence.map(e=>e.criterionId),['extra']);
  assert.equal(s.runId,before.runId);assert.equal(s.deadlineAt,before.deadlineAt);
  assert.equal(s.spec.maxActions,before.spec.maxActions);assert.equal(s.actions.length,before.actions.length+1);
  assert.equal(s.actions.at(-1)?.target,'plan-revision');
  assert.deepEqual(s.spec.protectedFiles,before.spec.protectedFiles);
  await assert.rejects(f.goal.complete({...f.ref,turnId,expectedRevision:s.revision}),/ACCEPTANCE_MISSING/);
  for(const id of ['base','final'])s=await f.goal.verify({...f.ref,turnId,expectedRevision:s.revision},id);
  assert.equal((await f.goal.complete({...f.ref,turnId,expectedRevision:s.revision})).state,'completed');
});

test('dynamic plan refuses unknown, missing, cyclic or duplicate criteria changes without consuming budget',async t=>{
  const f=await fixture(t,true,[{id:'a',description:'A',workflow:'firmware.build'},
    {id:'b',description:'B',workflow:'firmware.build',dependsOn:['a']}],undefined,8),turnId=randomUUID();
  const s=await f.goal.resume({...f.ref,turnId,expectedRevision:0});
  const ref={...f.ref,turnId,expectedRevision:s.revision};
  for(const plan of [{order:['a']},{order:['a','a']},{order:['a','x']},
    {addDependencies:[{criterionId:'a',dependsOn:'b'}]},
    {addDependencies:[{criterionId:'b',dependsOn:'a'}]},
    {addDependencies:[{criterionId:'b',dependsOn:'x'}]},
    {order:['a','b']},{}]){
    await assert.rejects(f.goal.checkpoint(ref,'invalid',false,plan),/DIRECT_GOAL_PLAN/);
    assert.deepEqual(await f.store.get('owner',f.ref.sessionId),s);
  }
  await assert.rejects(f.goal.checkpoint({...ref,expectedRevision:0},'stale',false,{order:['b','a']}),/STALE_REVISION/);
  await assert.rejects(f.goal.checkpoint({...ref,turnId:randomUUID()},'foreign',false,{order:['b','a']}),/LEASE_REQUIRED/);
});

test('dynamic plan preserves valid reorder evidence and refuses insufficient budget or changed protected manifest',async t=>{
  const criteria:DirectSpec['criteria']=[{id:'a',description:'A',workflow:'firmware.build'},{id:'b',description:'B',workflow:'firmware.build'}];
  const f=await fixture(t,true,criteria,undefined,4),turnId=randomUUID();
  let s=await f.goal.resume({...f.ref,turnId,expectedRevision:0});
  s=await f.goal.edit({...f.ref,turnId,expectedRevision:s.revision},'source.c','bad','good',sha('bad'));
  s=await f.goal.verify({...f.ref,turnId,expectedRevision:s.revision},'a');
  const ref={...f.ref,turnId,expectedRevision:s.revision};
  await assert.rejects(f.goal.checkpoint(ref,'unaffordable',false,{addDependencies:[{criterionId:'a',dependsOn:'b'}]}),/DIRECT_GOAL_PLAN_BUDGET/);
  assert.deepEqual(await f.store.get('owner',f.ref.sessionId),s);
  await fs.writeFile(path.join(f.wt,'test.c'),'weakened');
  await assert.rejects(f.goal.checkpoint(ref,'changed manifest',false,{order:['b','a']}),/PROTECTED_FILE_CHANGED/);
  await fs.writeFile(path.join(f.wt,'test.c'),'assertion');
  s=await f.goal.checkpoint(ref,'reorder only',false,{order:['b','a']});
  assert.deepEqual(s.evidence.map(e=>e.criterionId),['a']);
  s=await f.goal.verify({...f.ref,turnId,expectedRevision:s.revision},'b');
  assert.equal((await f.goal.complete({...f.ref,turnId,expectedRevision:s.revision})).state,'completed');
});

test('manifest hashing batches bounded concurrent reads without changing snapshot digest or freshness',async t=>{
  const f=await fixture(t,true,undefined,undefined,8,10);
  const turnId=randomUUID();
  let active=0,peak=0,reads=0;
  f.setReadHook(async()=>{active++;peak=Math.max(peak,active);reads++;try{await new Promise(r=>setTimeout(r,8));}finally{active--;}});
  let s=await f.goal.resume({...f.ref,turnId,expectedRevision:0});
  assert.equal(reads,12);assert.equal(peak,4);assert.equal(active,0);
  s=await f.goal.edit({...f.ref,turnId,expectedRevision:s.revision},'source.c','bad','good',sha('bad'));
  s=await f.goal.verify({...f.ref,turnId,expectedRevision:s.revision},'build');
  const items=Object.fromEntries([...s.spec.editableFiles,...s.spec.protectedFiles].sort().map(file=>[file,sha(file==='source.c'?'good':'assertion')]));
  assert.equal(s.evidence[0]?.snapshot,sha(JSON.stringify(items)));
  await fs.writeFile(path.join(f.wt,'extra-9.c'),'changed');
  const view=await f.goal.status(f.ref.sessionId,turnId);
  assert.equal(view.evidenceFreshness,'unavailable');assert.equal(view.continuation?.scheduledHandoff.decision,'review');
  assert.equal(active,0);
});
