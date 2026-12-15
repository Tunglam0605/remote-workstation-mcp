import * as z from 'zod/v4';
import type { McpServer } from '@modelcontextprotocol/server';
import type { AppContext } from '../context.js';
import { directSpec, directFile, type DirectState } from '../direct-goal-store.js';
import { describeDirectContinuation } from '../direct-goal-continuation.js';
import { audited } from '../security/audit.js';

const ref=z.object({sessionId:z.uuid(),runId:z.uuid(),expectedRevision:z.number().int().nonnegative().optional()});
const wrap=(v:DirectState|Awaited<ReturnType<AppContext['directGoal']['status']>>)=>{
  const value='runId' in v?{...v,continuation:describeDirectContinuation(v)}:v;
  return {content:[{type:'text' as const,text:JSON.stringify(value,null,2)}],structuredContent:value};
};
export function registerDirectGoalTools(server:McpServer,ctx:AppContext){
  const call=async<T extends DirectState|Awaited<ReturnType<AppContext['directGoal']['status']>>>(name:string,sessionId:string,fn:()=>Promise<T>)=>wrap(await audited(ctx.audit,name,undefined,()=>ctx.runInWorkSession(sessionId,fn)));
  const mutation={readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false};
  server.registerTool('work_direct_goal_start',{
    description:'Create a bounded ChatGPT-direct goal in an existing isolated worktree. ChatGPT itself plans, edits and verifies; never dispatches AI workers. Approve existing editable/protected files and typed verification criteria. Manifest evidence is scoped, not semantic proof.',
    inputSchema:z.object({sessionId:z.uuid(),spec:directSpec}),annotations:mutation
  },({sessionId,spec})=>call('work_direct_goal_start',sessionId,()=>ctx.directGoal.start(sessionId,spec)));
  server.registerTool('work_direct_goal_status',{
    description:'Read direct goal checkpoint, actions, evidence, next step, and remaining budget. Inspect continuation.disposition and revision. Continue actionable work within the current turn; later clients must re-read status and pass expectedRevision. This never starts another model turn.',
    inputSchema:z.object({sessionId:z.uuid()}),annotations:{readOnlyHint:true,idempotentHint:true,openWorldHint:false}
  },({sessionId})=>call('work_direct_goal_status',sessionId,()=>ctx.directGoal.status(sessionId)));
  server.registerTool('work_direct_goal_edit',{
    description:'ChatGPT supplies exact source patch with expected SHA256, exactly one match and an approved worktree file. Records action before mutation, invalidates earlier verification. No AI worker.',
    inputSchema:ref.extend({file:directFile,find:z.string().min(1).max(65536),replace:z.string().max(65536),expectedSha256:z.string().regex(/^[a-f0-9]{64}$/)}),annotations:{...mutation,destructiveHint:true}
  },({sessionId,runId,expectedRevision,file,find,replace,expectedSha256})=>call('work_direct_goal_edit',sessionId,()=>ctx.directGoal.edit({sessionId,runId,expectedRevision},file,find,replace,expectedSha256)));
  server.registerTool('work_direct_goal_verify',{
    description:'Run an approved typed software build/test criterion in the isolated worktree; persist actual Workflow Run and file-manifest evidence. Environment/policy/unknown failures block; source failures return a next action for ChatGPT. No flash, deploy, shell or external AI worker.',
    inputSchema:ref.extend({criterionId:z.string().min(1).max(64)}),annotations:{...mutation,destructiveHint:true}
  },({sessionId,runId,expectedRevision,criterionId})=>call('work_direct_goal_verify',sessionId,()=>ctx.directGoal.verify({sessionId,runId,expectedRevision},criterionId)));
  server.registerTool('work_direct_goal_checkpoint',{
    description:'Persist a bounded next action for later explicit continuation. Counts against goal action budget.',
    inputSchema:ref.extend({nextAction:z.string().min(1).max(1024)}),annotations:mutation
  },({sessionId,runId,expectedRevision,nextAction})=>call('work_direct_goal_checkpoint',sessionId,()=>ctx.directGoal.checkpoint({sessionId,runId,expectedRevision},nextAction)));
  server.registerTool('work_direct_goal_pause',{
    description:'Pause at an action boundary. Does not cancel active verification.',
    inputSchema:ref,annotations:mutation
  },({sessionId,runId,expectedRevision})=>call('work_direct_goal_pause',sessionId,()=>ctx.directGoal.pause({sessionId,runId,expectedRevision})));
  server.registerTool('work_direct_goal_resume',{
    description:'Explicitly resume same direct goal and budget. Inspect pending/uncertain actions before acknowledging; never replays an action or launches an AI model.',
    inputSchema:ref.extend({acknowledgeUncertain:z.boolean().default(false)}),annotations:mutation
  },({sessionId,runId,expectedRevision,acknowledgeUncertain})=>call('work_direct_goal_resume',sessionId,()=>ctx.directGoal.resume({sessionId,runId,expectedRevision},acknowledgeUncertain)));
  server.registerTool('work_direct_goal_complete',{
    description:'Complete only if every approved criterion has durable successful workflow evidence for the current manifest and protected files remain unchanged. ChatGPT separately reviews semantic requirements.',
    inputSchema:ref,annotations:mutation
  },({sessionId,runId,expectedRevision})=>call('work_direct_goal_complete',sessionId,()=>ctx.directGoal.complete({sessionId,runId,expectedRevision})));
}
