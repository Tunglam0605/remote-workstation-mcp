import type { DirectState } from './direct-goal-store.js';
import { dependenciesSatisfied } from './direct-goal-graph.js';

export type ContinuationDisposition =
  'verify' | 'repair' | 'complete' | 'hold' | 'stop';

// Chỉ mô tả quyền tiếp tục; client quyết định kích hoạt lượt ChatGPT.
type ScheduledHandoff = {
  decision: 'resume' | 'wait' | 'review' | 'stop';
  reason: string;
  resumeArgs: {sessionId:string;runId:string;expectedRevision:number;acknowledgeUncertain:false} | null;
  requiresFreshTurnId: boolean;
};

function describeScheduledHandoff(state:DirectState,inFlight:boolean,nowMs:number,workRemaining:boolean):ScheduledHandoff {
  const hold = (decision:'wait'|'review'|'stop',reason:string):ScheduledHandoff =>
    ({decision,reason,resumeArgs:null,requiresFreshTurnId:false});
  if(state.state==='completed'||state.state==='budget-exhausted')return hold('stop',state.state);
  if(nowMs>=Date.parse(state.deadlineAt))return hold('stop','deadline-reached');
  if(inFlight)return hold('wait','action-in-flight');
  if(state.actions.some(a=>a.status==='pending'||a.status==='uncertain'))
    return hold('review','reconcile-action');
  if(state.state!=='active')return hold('review',state.state);
  if(state.actions.length>=state.spec.maxActions&&workRemaining)return hold('stop','action-budget-exhausted');
  if(!state.spec.leaseRequired)return hold('review','lease-not-enabled');
  if(state.turnLease&&nowMs<Date.parse(state.turnLease.expiresAt))return hold('wait','turn-lease-held');
  return {decision:'resume',reason:'turn-lease-required',
    resumeArgs:{sessionId:state.sessionId,runId:state.runId,expectedRevision:state.revision,acknowledgeUncertain:false},
    requiresFreshTurnId:true};
}

export function describeDirectContinuation(state: DirectState, inFlight = false, nowMs = Date.now(), turnId?:string, observedPendingFiles?:string[]) {
  const remainingActions = state.spec.maxActions - state.actions.length;
  const pending = state.actions.some(action => action.status === 'pending');
  const missingCriteria = state.spec.criteria.filter(c =>
    !state.evidence.some(e => e.criterionId === c.id)).map(c => c.id);
  const readyCriteria=state.spec.criteria.filter(c=>missingCriteria.includes(c.id)&&dependenciesSatisfied(c,state.evidence)).map(c=>c.id);
  const pendingFiles=observedPendingFiles??(state.spec.fileLifecycle??[]).filter(f=>!state.actions.some(a=>a.kind===f.operation&&a.target===f.file&&(a.status==='succeeded'||a.status==='uncertain'))).map(f=>f.file);
  const last = [...state.actions].reverse().find(a => a.kind !== 'checkpoint');
  const leaseActive=Boolean(state.turnLease&&nowMs<Date.parse(state.turnLease.expiresAt));
  const leaseOwned=Boolean(leaseActive&&turnId&&state.turnLease?.holder===turnId);
  const ref = { sessionId: state.sessionId, runId: state.runId, expectedRevision: state.revision,
    ...(state.spec.leaseRequired&&leaseOwned?{turnId}: {}) };
  let disposition: ContinuationDisposition;
  let reason: string;
  let nextTool: string | null = null;
  let args: Record<string, unknown> | null = null;

  // Không lập lịch ngầm, không tự replay, không gia hạn ngân sách.
  if (state.state === 'completed' || state.state === 'budget-exhausted') {
    disposition = 'stop'; reason = state.state;
  } else if (nowMs >= Date.parse(state.deadlineAt)) {
    disposition = 'stop'; reason = 'deadline-reached';
  } else if (pending || inFlight || state.state !== 'active') {
    disposition = 'hold';
    reason = pending ? (inFlight ? 'action-in-flight' : 'reconcile-pending-action') : inFlight ? 'action-in-flight' : state.state;
  } else if (remainingActions <= 0 && (missingCriteria.length||pendingFiles.length)) {
    disposition = 'stop'; reason = 'action-budget-exhausted';
  } else if (state.spec.leaseRequired&&!leaseOwned) {
    disposition='hold'; reason=leaseActive?'turn-lease-held':'turn-lease-required';
  } else if (pendingFiles.length) {
    disposition='repair';reason='approved-file-lifecycle-pending';
  } else if (!missingCriteria.length) {
    // Complete performs a fresh manifest/evidence check; not a success claim.
    disposition = 'complete'; reason = 'all-recorded-criteria-have-evidence';
    nextTool = 'work_direct_goal_complete'; args = ref;
  } else if (last?.kind === 'verify' && last.status === 'failed' && last.failure === 'source') {
    disposition = 'repair'; reason = 'source-diagnostic-needs-chatgpt-review';
  } else if (!readyCriteria.length) {
    disposition = 'hold'; reason = 'no-ready-criterion';
  } else {
    disposition = 'verify'; reason = 'unverified-criterion';
    nextTool = 'work_direct_goal_verify'; args = { ...ref, criterionId: readyCriteria[0] };
  }
  const actionable = disposition === 'verify' || disposition === 'repair' || disposition === 'complete';
  return {
    version: 1 as const, disposition, reason, actionable, remainingActions,
    deadlineAt: state.deadlineAt, revision: state.revision, missingCriteria, readyCriteria, pendingFiles,
    nextTool, args,
    scheduledHandoff:describeScheduledHandoff(state,inFlight,nowMs,missingCriteria.length>0||pendingFiles.length>0),
    lease:{required:Boolean(state.spec.leaseRequired),active:leaseActive,owned:leaseOwned,
      expiresAt:state.turnLease?.expiresAt??null},
    trigger: { kind: 'client-controlled' as const, serverStartsModelTurn: false, automaticDispatch: false },
    instruction: actionable
      ? 'Continue in the current ChatGPT turn if permitted. Re-read status before any later turn; use the observed revision. A repair requires ChatGPT to inspect and supply an approved patch. Never reset budgets.'
      : 'Do not automatically replay, resume, or start a replacement goal. Report the hold/stop reason and preserve the checkpoint.'
  };
}
