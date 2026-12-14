import * as z from 'zod/v4';
import type { McpServer } from '@modelcontextprotocol/server';
import type { AppContext } from '../context.js';
import { directSpec, directFile } from '../direct-goal-store.js';
import { audited } from '../security/audit.js';

const ref=z.object({sessionId:z.uuid(),runId:z.uuid()});
const wrap=(v:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(v,null,2)}],structuredContent:v as Record<string,unknown>});
export function registerDirectGoalTools(server:McpServer,ctx:AppContext){
  const call=async<T>(name:string,sessionId:string,fn:()=>Promise<T>)=>wrap(await audited(ctx.audit,name,undefined,()=>ctx.runInWorkSession(sessionId,fn)));
  const mutation={readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false};
  server.registerTool('work_direct_goal_start',{
    description:'Create a bounded ChatGPT-direct goal in an existing isolated worktree. ChatGPT itself plans, edits and verifies; never dispatches AI workers. Approve existing editable/protected files and typed verification criteria. Manifest evidence is scoped, not semantic proof.',
    inputSchema:z.object({sessionId:z.uuid(),spec:directSpec}),annotations:mutation
  },({sessionId,spec})=>call('work_direct_goal_start',sessionId,()=>ctx.directGoal.start(sessionId,spec)));
  server.registerTool('work_direct_goal_status',{
    description:'Read direct goal checkpoint, actions, evidence, next step, and remaining budget. Continue through tools within the current ChatGPT turn; this never starts another model turn.',
    inputSchema:z.object({sessionId:z.uuid()}),annotations:{readOnlyHint:true,idempotentHint:true,openWorldHint:false}
  },({sessionId})=>call('work_direct_goal_status',sessionId,()=>ctx.directGoal.status(sessionId)));
  server.registerTool('work_direct_goal_edit',{
    description:'ChatGPT supplies exact source patch with expected SHA256, exactly one match and an approved worktree file. Records action before mutation, invalidates earlier verification. No AI worker.',
    inputSchema:ref.extend({file:directFile,find:z.string().min(1).max(65536),replace:z.string().max(65536),expectedSha256:z.string().regex(/^[a-f0-9]{64}$/)}),annotations:{...mutation,destructiveHint:true}
  },({sessionId,runId,file,find,replace,expectedSha256})=>call('work_direct_goal_edit',sessionId,()=>ctx.directGoal.edit({sessionId,runId},file,find,replace,expectedSha256)));
  server.registerTool('work_direct_goal_verify',{
    description:'Run an approved typed software build/test criterion in the isolated worktree; persist actual Workflow Run and file-manifest evidence. Environment/policy/unknown failures block; source failures return a next action for ChatGPT. No flash, deploy, shell or external AI worker.',
    inputSchema:ref.extend({criterionId:z.string().min(1).max(64)}),annotations:{...mutation,destructiveHint:true}
  },({sessionId,runId,criterionId})=>call('work_direct_goal_verify',sessionId,()=>ctx.directGoal.verify({sessionId,runId},criterionId)));
  server.registerTool('work_direct_goal_checkpoint',{
    description:'Persist a bounded next action for later explicit continuation. Counts against goal action budget.',
    inputSchema:ref.extend({nextAction:z.string().min(1).max(1024)}),annotations:mutation
  },({sessionId,runId,nextAction})=>call('work_direct_goal_checkpoint',sessionId,()=>ctx.directGoal.checkpoint({sessionId,runId},nextAction)));
  server.registerTool('work_direct_goal_pause',{
    description:'Pause at an action boundary. Does not cancel active verification.',
    inputSchema:ref,annotations:mutation
  },({sessionId,runId})=>call('work_direct_goal_pause',sessionId,()=>ctx.directGoal.pause({sessionId,runId})));
  server.registerTool('work_direct_goal_resume',{
    description:'Explicitly resume same direct goal and budget. Inspect pending/uncertain actions before acknowledging; never replays an action or launches an AI model.',
    inputSchema:ref.extend({acknowledgeUncertain:z.boolean().default(false)}),annotations:mutation
  },({sessionId,runId,acknowledgeUncertain})=>call('work_direct_goal_resume',sessionId,()=>ctx.directGoal.resume({sessionId,runId},acknowledgeUncertain)));
  server.registerTool('work_direct_goal_complete',{
    description:'Complete only if every approved criterion has durable successful workflow evidence for the current manifest and protected files remain unchanged. ChatGPT separately reviews semantic requirements.',
    inputSchema:ref,annotations:mutation
  },({sessionId,runId})=>call('work_direct_goal_complete',sessionId,()=>ctx.directGoal.complete({sessionId,runId})));
}
