import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod/v4';
import { atomicRenameWithRetry } from './task-attempt-store.js';
import { setupConfigDir } from './setup/settings.js';
import { graphError, validEvidenceOrder } from './direct-goal-graph.js';

export const directWorkflow = z.enum(['firmware.build', 'platformio.build', 'ros2.build', 'ros2.test', 'node.build', 'node.test']);
export const directFile = z.string().min(1).max(512).refine(v =>
  !v.includes('\\') && !v.includes(':') && !v.includes('\0') &&
  v.split('/').every(p => p.length > 0 && p !== '.' && p !== '..' && p.toLowerCase() !== '.git' && p.normalize('NFC')===p &&
    !/[. ]$/.test(p) && !/[<>:"|?*\x00-\x1f]/.test(p) &&
    !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(p) &&
    !['__proto__','constructor','prototype'].includes(p.toLowerCase())),
  'Use a normalized worktree-relative file path, excluding Git metadata.');
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const directCriterion = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), description: z.string().min(1).max(512),
  dependsOn: z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)).max(15).optional(),
  workflow: directWorkflow, platformioEnvironment: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/).optional()
}).strict();
export const directSpec = z.object({
  objective: z.string().min(1).max(2048),
  editableFiles: z.array(directFile).max(64),
  fileLifecycle: z.array(z.object({file:directFile,operation:z.enum(['create','delete'])}).strict()).max(16).optional(),
  protectedFiles: z.array(directFile).min(1).max(64),
  criteria: z.array(directCriterion).min(1).max(16),
  maxActions: z.number().int().min(1).max(128).default(32),
  maxMinutes: z.number().int().min(1).max(240).default(60),
  leaseRequired: z.literal(true).optional()
}).strict().superRefine((v, ctx) => {
  const files = [...v.editableFiles,...v.protectedFiles,...(v.fileLifecycle??[]).map(f=>f.file)].map(p=>p.toLowerCase());
  if(!v.editableFiles.length&&!v.fileLifecycle?.length)ctx.addIssue({code:'custom',message:'No approved mutable file.'});
  if(files.some(p=>files.some(other=>other!==p&&other.startsWith(p+'/'))))
    ctx.addIssue({code:'custom',message:'File path conflicts with a parent path.'});
  if (new Set(files).size !== files.length || new Set(v.criteria.map(c => c.id)).size !== v.criteria.length)
    ctx.addIssue({code:'custom', message:'Duplicate file or criterion.'});
  const dependencyError=graphError(v.criteria);
  if(dependencyError)ctx.addIssue({code:'custom',message:dependencyError});
  if(v.criteria.some(c=>c.workflow.startsWith('node.')) &&
     !['package.json','package-lock.json'].every(f=>v.protectedFiles.includes(f)))
    ctx.addIssue({code:'custom',message:'Node criteria require immutable package.json and package-lock.json.'});
});
export type DirectSpec = z.infer<typeof directSpec>;
const action = z.object({
  id: z.uuid(), kind: z.enum(['edit','verify','checkpoint','create','delete']), target: z.string().max(512),
  startedAt: z.iso.datetime(), endedAt: z.iso.datetime().optional(),
  status: z.enum(['pending','succeeded','failed','uncertain']),
  detail: z.string().max(2048).optional(),
  failure: z.enum(['source','environment','policy','unknown']).optional(),
  workflowRunId: z.uuid().optional(), snapshot: hash.optional(), rollbackCommit:z.string().regex(/^[a-f0-9]{40,64}$/).optional()
}).strict();
const evidence = z.object({criterionId:z.string(), workflowRunId:z.uuid(), snapshot:hash, actionId:z.uuid()}).strict();
export const directState = z.object({
  version:z.literal(1), runId:z.uuid(), principalId:z.string().min(1), sessionId:z.uuid(),
  workspace:z.string().min(1), worktreePath:z.string().min(1), spec:directSpec,
  state:z.enum(['active','paused','blocked','completed','budget-exhausted','interrupted']),
  startedAt:z.iso.datetime(), deadlineAt:z.iso.datetime(), revision:z.number().int().min(0),
  protectedHashes:z.record(z.string(),hash), actions:z.array(action).max(128), evidence:z.array(evidence).max(16),
  nextAction:z.string().max(1024), reason:z.string().max(2048).optional(),
  turnLease:z.object({holder:z.uuid(),expiresAt:z.iso.datetime()}).strict().optional()
}).strict().superRefine((v,ctx)=>{
  if(v.actions.length>v.spec.maxActions || v.actions.filter(a=>a.status==='pending').length>1 ||
     Date.parse(v.deadlineAt)<Date.parse(v.startedAt) ||
     (v.turnLease!==undefined && (!v.spec.leaseRequired ||
       Date.parse(v.turnLease.expiresAt)>Date.parse(v.deadlineAt) ||
       Date.parse(v.turnLease.expiresAt)<Date.parse(v.startedAt) ||
       v.state==='completed' || v.state==='paused')) ||
     new Set(v.actions.map(a=>a.id)).size!==v.actions.length ||
     v.actions.some(a=>(a.kind==='create'||a.kind==='delete')&&
       (!v.spec.fileLifecycle?.some(f=>f.file===a.target&&f.operation===a.kind)||(a.kind==='delete'&&!a.rollbackCommit))) ||
     new Set(v.evidence.map(e=>e.criterionId)).size!==v.evidence.length ||
     v.spec.protectedFiles.some(f=>!v.protectedHashes[f]) ||
     !validEvidenceOrder(v.spec.criteria,v.evidence,v.actions.map(a=>a.id)) ||
     v.evidence.some(e=>!v.spec.criteria.some(c=>c.id===e.criterionId) ||
       !v.actions.some(a=>a.id===e.actionId&&a.kind==='verify'&&a.target===e.criterionId&&a.status==='succeeded'&&a.workflowRunId===e.workflowRunId&&a.snapshot===e.snapshot)))
    ctx.addIssue({code:'custom',message:'Invalid direct goal state invariants.'});
});
export type DirectState = z.infer<typeof directState>;
export type DirectAction = z.infer<typeof action>;

export class DirectGoalStore {
  private tail: Promise<void> = Promise.resolve();
  constructor(private readonly root = path.join(setupConfigDir(),'direct-goals')) {}
  private file(owner: string, session: string) {
    return path.join(this.root,createHash('sha256').update(JSON.stringify([owner,session])).digest('hex')+'.json');
  }
  private serialize<T>(fn:()=>Promise<T>):Promise<T> {
    const result=this.tail.then(fn); this.tail=result.then(()=>undefined,()=>undefined); return result;
  }
  private async read(owner:string,session:string):Promise<DirectState|undefined> {
    try {
      const f=this.file(owner,session);
      if((await fs.stat(f)).size>1024*1024) throw new Error('DIRECT_GOAL_STATE_TOO_LARGE');
      const v=directState.parse(JSON.parse(await fs.readFile(f,'utf8')));
      if(v.principalId!==owner||v.sessionId!==session) throw new Error('DIRECT_GOAL_OWNER_MISMATCH');
      return v;
    } catch(e) { if((e as NodeJS.ErrnoException).code==='ENOENT') return undefined; throw e; }
  }
  get(owner:string,session:string) { return this.serialize(()=>this.read(owner,session)); }
  update(owner:string,session:string,fn:(old:DirectState|undefined)=>Promise<DirectState>|DirectState) {
    return this.serialize(async()=>{
      const old=await this.read(owner,session);
      const revision=old?old.revision+1:0;
      const v=directState.parse(await fn(old));
      if(v.principalId!==owner||v.sessionId!==session||v.revision!==revision) throw new Error('DIRECT_GOAL_REVISION');
      const record=JSON.stringify(v)+'\n';
      if(Buffer.byteLength(record)>1024*1024) throw new Error('DIRECT_GOAL_STATE_TOO_LARGE');
      await fs.mkdir(this.root,{recursive:true,mode:0o700});
      const dest=this.file(owner,session), tmp=dest+'.'+randomUUID()+'.tmp';
      try { await fs.writeFile(tmp,record,{flag:'wx',mode:0o600}); await atomicRenameWithRetry(tmp,dest); }
      finally { await fs.rm(tmp,{force:true}).catch(()=>undefined); }
      return v;
    });
  }
}
