import * as z from 'zod/v4';
import type { McpServer } from '@modelcontextprotocol/server';
import type { AppContext } from '../context.js';
import { directSpec, directFile, type DirectState } from '../direct-goal-store.js';
import { describeDirectContinuation } from '../direct-goal-continuation.js';
import { audited } from '../security/audit.js';

const ref=z.object({sessionId:z.uuid(),runId:z.uuid(),expectedRevision:z.number().int().nonnegative().optional(),turnId:z.uuid().optional()});
const wrap=(v:DirectState|Awaited<ReturnType<AppContext['directGoal']['status']>>,turnId?:string)=>{
  const value='runId' in v?{...v,continuation:describeDirectContinuation(v,false,Date.now(),turnId)}:v;
  return {content:[{type:'text' as const,text:JSON.stringify(value,null,2)}],structuredContent:value};
};
export function registerDirectGoalTools(server:McpServer,ctx:AppContext){
  const call=async<T extends DirectState|Awaited<ReturnType<AppContext['directGoal']['status']>>>(name:string,sessionId:string,fn:()=>Promise<T>,turnId?:string)=>wrap(await audited(ctx.audit,name,undefined,()=>ctx.runInWorkSession(sessionId,fn)),turnId);
  const mutation={readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false};
  server.registerTool('work_direct_goal_start',{
    description:'Create a bounded ChatGPT-direct goal in an existing isolated worktree. ChatGPT itself plans, edits and verifies; never dispatches AI workers. Approve existing editable/protected files and typed verification criteria. Manifest evidence is scoped, not semantic proof.',
    inputSchema:z.object({sessionId:z.uuid(),spec:directSpec}),annotations:mutation
  },({sessionId,spec})=>call('work_direct_goal_start',sessionId,()=>ctx.directGoal.start(sessionId,spec)));
  server.registerTool('work_direct_goal_status',{
    description:'Read direct goal checkpoint, actions, evidence, next step, and remaining budget. Inspect continuation.disposition, readyCriteria, evidenceFreshness and revision. Continue actionable work within the current turn; later clients must re-read status and pass expectedRevision. This never starts another model turn.',
    inputSchema:z.object({sessionId:z.uuid(),turnId:z.uuid().optional()}),annotations:{readOnlyHint:true,idempotentHint:true,openWorldHint:false}
  },({sessionId,turnId})=>call('work_direct_goal_status',sessionId,()=>ctx.directGoal.status(sessionId,turnId),turnId));
  server.registerTool('work_direct_goal_edit',{
    description:'ChatGPT supplies exact source patch with expected SHA256, exactly one match and an approved worktree file. Records action before mutation, invalidates earlier verification. No AI worker.',
    inputSchema:ref.extend({file:directFile,find:z.string().min(1).max(65536),replace:z.string().max(65536),expectedSha256:z.string().regex(/^[a-f0-9]{64}$/)}),annotations:{...mutation,destructiveHint:true}
  },({sessionId,runId,expectedRevision,turnId,file,find,replace,expectedSha256})=>call('work_direct_goal_edit',sessionId,()=>ctx.directGoal.edit({sessionId,runId,expectedRevision,turnId},file,find,replace,expectedSha256),turnId));
  server.registerTool('work_direct_goal_file',{
    description:'Create an approved absent regular text file, or delete an approved regular file only when its exact SHA-256 matches a recoverable Git HEAD blob. No recursive deletion, overwrite or implicit scope expansion.',
    inputSchema:ref.extend({file:directFile,operation:z.enum(['create','delete']),content:z.string().max(65536).optional(),expectedSha256:z.string().regex(/^[a-f0-9]{64}$/).optional()}),annotations:{...mutation,destructiveHint:true}
  },({sessionId,runId,expectedRevision,turnId,file,operation,content,expectedSha256})=>call('work_direct_goal_file',sessionId,()=>ctx.directGoal.mutateFile({sessionId,runId,expectedRevision,turnId},file,operation,content,expectedSha256),turnId));
  server.registerTool('work_direct_goal_verify',{
    description:'Run an approved typed software build/test criterion in the isolated worktree; persist actual Workflow Run and file-manifest evidence. Environment/policy/unknown failures block; source failures return a next action for ChatGPT. No flash, deploy, shell or external AI worker.',
    inputSchema:ref.extend({criterionId:z.string().min(1).max(64)}),annotations:{...mutation,destructiveHint:true}
  },({sessionId,runId,expectedRevision,turnId,criterionId})=>call('work_direct_goal_verify',sessionId,()=>ctx.directGoal.verify({sessionId,runId,expectedRevision,turnId},criterionId),turnId));
  server.registerTool('work_direct_goal_checkpoint',{
    description:'Persist a bounded next action; optional releaseLease hands off to a later turn. Optional plan reorders existing approved criteria and adds prerequisite edges only. Requires active lease, revalidates manifest and invalidates affected evidence. Counts against original action budget.',
    inputSchema:ref.extend({nextAction:z.string().min(1).max(1024),releaseLease:z.boolean().default(false),
      plan:z.object({order:z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)).min(1).max(16).optional(),
        addDependencies:z.array(z.object({criterionId:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
          dependsOn:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)}).strict()).max(8).optional()}).strict().optional()}),annotations:mutation
  },({sessionId,runId,expectedRevision,turnId,nextAction,releaseLease,plan})=>call('work_direct_goal_checkpoint',sessionId,()=>ctx.directGoal.checkpoint({sessionId,runId,expectedRevision,turnId},nextAction,releaseLease,plan),turnId));
  server.registerTool('work_direct_goal_pause',{
    description:'Pause at an action boundary. Does not cancel active verification.',
    inputSchema:ref,annotations:mutation
  },({sessionId,runId,expectedRevision,turnId})=>call('work_direct_goal_pause',sessionId,()=>ctx.directGoal.pause({sessionId,runId,expectedRevision,turnId}),turnId));
  server.registerTool('work_direct_goal_resume',{
    description:'Explicitly resume same goal and budget. For leaseRequired goals supply a fresh per-turn UUID and current expectedRevision to acquire or renew the bounded lease. Inspect pending/uncertain actions before acknowledging; never replays an action or launches an AI model.',
    inputSchema:ref.extend({acknowledgeUncertain:z.boolean().default(false)}),annotations:mutation
  },({sessionId,runId,expectedRevision,turnId,acknowledgeUncertain})=>call('work_direct_goal_resume',sessionId,()=>ctx.directGoal.resume({sessionId,runId,expectedRevision,turnId},acknowledgeUncertain),turnId));
  server.registerTool('work_direct_goal_complete',{
    description:'Complete only if every approved criterion has durable successful workflow evidence for the current manifest and protected files remain unchanged. ChatGPT separately reviews semantic requirements.',
    inputSchema:ref,annotations:mutation
  },({sessionId,runId,expectedRevision,turnId})=>call('work_direct_goal_complete',sessionId,()=>ctx.directGoal.complete({sessionId,runId,expectedRevision,turnId}),turnId));
}
