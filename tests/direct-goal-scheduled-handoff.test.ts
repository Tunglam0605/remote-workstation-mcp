import assert from 'node:assert/strict';
import test from 'node:test';
import type {DirectState} from '../src/direct-goal-store.js';
import {describeDirectContinuation} from '../src/direct-goal-continuation.js';

const now=Date.parse('2026-01-01T01:00:00.000Z');
const turn='155b758f-6a7f-4f26-846c-42090c6ed136';
const state:DirectState={
  version:1,runId:'ab9042bb-cfb4-47e3-a3a4-b6b4018f5c57',
  principalId:'fixture',sessionId:'52732248-935a-4907-af94-0d75f833a2d3',
  workspace:'fixture',worktreePath:'fixture.rwmcp',
  spec:{objective:'Scheduled handoff contract',editableFiles:['source.ts'],protectedFiles:['test.ts'],
    criteria:[{id:'verify',description:'test',workflow:'firmware.build'}],maxActions:12,maxMinutes:240,leaseRequired:true},
  state:'active',startedAt:'2026-01-01T00:00:00.000Z',deadlineAt:'2026-01-01T04:00:00.000Z',
  revision:7,protectedHashes:{'test.ts':'a'.repeat(64)},actions:[],evidence:[],nextAction:'Verify'
};
const handoff=(s:DirectState,inFlight=false,at=now)=>describeDirectContinuation(s,inFlight,at).scheduledHandoff;

test('scheduled handoff authorizes only a fresh lease claim against observed revision',()=>{
  const expected={decision:'resume',reason:'turn-lease-required',
    resumeArgs:{sessionId:state.sessionId,runId:state.runId,expectedRevision:state.revision,acknowledgeUncertain:false},
    requiresFreshTurnId:true};
  assert.deepEqual(handoff(state),expected);
  assert.deepEqual(handoff({...state,turnLease:{holder:turn,expiresAt:new Date(now-1).toISOString()}}),expected);
  const decision=describeDirectContinuation(state,false,now);
  assert.equal(decision.actionable,false);
  assert.equal(decision.nextTool,null);
  assert.equal(decision.trigger.serverStartsModelTurn,false);
});

test('scheduled handoff waits on live lease or active action and never claims it',()=>{
  for(const s of [
    handoff({...state,turnLease:{holder:turn,expiresAt:new Date(now+1000).toISOString()}}),
    handoff(state,true)
  ]){
    assert.equal(s.decision,'wait');assert.equal(s.resumeArgs,null);
  }
});

test('scheduled handoff refuses paused, blocked, interrupted, uncertain and non-leased states',()=>{
  const pending={id:'b261a239-d632-49f3-b0a3-11d441dbbd44',kind:'edit' as const,target:'source.ts',startedAt:state.startedAt,status:'pending' as const};
  for(const s of [
    {...state,state:'paused' as const},{...state,state:'blocked' as const},{...state,state:'interrupted' as const},
    {...state,actions:[pending]},{...state,actions:[{...pending,status:'uncertain' as const,endedAt:state.startedAt}]},
    {...state,spec:{...state.spec,leaseRequired:undefined}}
  ]){
    const d=handoff(s);assert.equal(d.decision,'review');assert.equal(d.resumeArgs,null);
  }
});

test('scheduled handoff stops at completed state or original deadline and budget',()=>{
  const action={id:'b261a239-d632-49f3-b0a3-11d441dbbd44',kind:'checkpoint' as const,target:'context',startedAt:state.startedAt,endedAt:state.startedAt,status:'succeeded' as const};
  for(const d of [
    handoff({...state,state:'completed'}),
    handoff({...state,state:'budget-exhausted'}),
    handoff(state,false,Date.parse(state.deadlineAt)),
    handoff({...state,spec:{...state.spec,maxActions:1},actions:[action]})
  ]){
    assert.equal(d.decision,'stop');assert.equal(d.resumeArgs,null);
  }
});
