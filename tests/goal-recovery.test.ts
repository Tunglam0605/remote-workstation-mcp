import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runWithWorkSession } from '../src/security/execution-context.js';
import { runAsPrincipal } from '../src/security/request-principal.js';
import { TaskGraphStore } from '../src/task-graph.js';
import { TaskAttemptStore } from '../src/task-attempt-store.js';
import { WorkflowRunStore } from '../src/workflow-run-store.js';
import { GoalRecoveryService } from '../src/goal-recovery.js';
import { GoalCheckpointStore } from '../src/goal-checkpoint-store.js';
import { ObjectiveGoalLoopService } from '../src/objective-goal-loop.js';
import { goalPlanIdentity } from '../src/goal-plan-contract.js';
import type { ObjectiveWaveExecutionResult } from '../src/objective-wave-execution.js';

const session = '11111111-1111-4111-8111-111111111111';
async function fixture(t: test.TestContext, workflow = 'firmware.build', projectPath = 'isolated') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rwmcp-goal-v2-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let tick = 0;
  const now = () => new Date(1_800_000_000_000 + tick++ * 1000);
  const graphs = new TaskGraphStore('owner', { file: path.join(dir, 'graphs.json'), now });
  const attempts = new TaskAttemptStore('owner', { file: path.join(dir, 'attempts.json'), now });
  const workflows = new WorkflowRunStore('owner', { file: path.join(dir, 'workflows.json'), now });
  const checkpoints = new GoalCheckpointStore(path.join(dir, 'checkpoints'));
  const recovery = new GoalRecoveryService(attempts, workflows, graphs,
    { status: async () => ({ sessionId: session, workspace: 'projects', repoPath: 'original', worktreePath: 'isolated' }) },
    { resolveExisting: async (_workspace, relative = '.') => path.resolve(dir, relative) });
  const objective = await graphs.create({ name: 'Build', objective: 'Implement and verify build.' });
  const impl = await graphs.addTask(objective.id, { title: 'Implement feature', description: 'Keep behavior X unchanged.',
    execution: { kind: 'worker-provider', providerId: 'codex-local' },
    concurrency: { operation: 'source.edit', key: 'isolated' } });
  const verify = await graphs.addTask(objective.id, { title: 'Build', dependencies: [impl.id],
    execution: { kind: 'engineering-workflow', workspace: 'projects', projectPath, workflow, parameters: {} },
    concurrency: { operation: 'build.isolated', key: 'isolated' } });
  const rules = [{ verificationTaskId: verify.id, templateTaskId: impl.id }];
  let failures = 1;
  let evidenceEnabled = true;
  const runner = async (id: string): Promise<ObjectiveWaveExecutionResult> => {
    const ready = (await graphs.get(id)).tasks.find(t => t.status === 'ready');
    if (!ready) throw new Error('no ready work');
    const task = await graphs.startTask(id, ready.id);
    const attempt = (await attempts.begin(id, task.id, task.generation)).attempt;
    let status: 'succeeded' | 'failed' = 'succeeded';
    let workflowRunId: string | undefined;
    if (task.execution?.kind === 'engineering-workflow') {
      status = failures-- > 0 ? 'failed' : 'succeeded';
      if (evidenceEnabled) {
        const run = await workflows.begin(task.execution.workspace, task.execution.projectPath, task.execution.workflow);
        await workflows.finish(run.id, status);
        workflowRunId = run.id;
      }
    }
    await graphs.finishTask(id, task.id, status);
    await attempts.finish(attempt.id, status, { workflowRunId });
    const graph = await graphs.get(id);
    return { objectiveId: id, selectedTaskIds: [task.id], serializedWorkerTask: task.execution?.kind === 'worker-provider',
      results: [{ taskId: task.id, title: task.title, status }], objectiveStatus: graph.status,
      remainingReady: graph.tasks.filter(t => t.status === 'ready').length, authority: 'bounded-wave-execution', note: 'fixture' };
  };
  const loop = new ObjectiveGoalLoopService(graphs, { executeWave: runner }, recovery, checkpoints);
  return { graphs, attempts, workflows, recovery, checkpoints, objective, impl, verify, rules, loop, runner,
    setFailures: (n: number) => { failures = n; }, disableEvidence: () => { evidenceEnabled = false; } };
}

async function settled(loop: ObjectiveGoalLoopService, id: string) {
  for (let i = 0; i < 500; i++) {
    const result = await loop.status(id);
    if (result.run && !result.settling && !['running', 'pausing'].includes(result.run.state)) {
      // Allow the final checkpoint to flush.
      return result.run;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('loop did not settle');
}

test('failed isolated build inserts bounded repair then reruns exact verification generation with durable evidence', async t => runWithWorkSession(session, async () => {
  const f = await fixture(t);
  await f.loop.start(f.objective.id, { maxRepairs: 2, repairRules: f.rules });
  const result = await settled(f.loop, f.objective.id);
  assert.equal(result.state, 'completed', result.reason);
  assert.equal(result.repairs, 1);
  assert.equal(result.waves, 4);
  assert.equal(result.evidence?.[0]?.generation, 2);
  const graph = await f.graphs.get(f.objective.id);
  const repair = graph.tasks.find(task => result.repairTaskIds.includes(task.id))!;
  assert.match(repair.description!, /Keep behavior X unchanged/);
  assert.deepEqual(repair.execution, f.impl.execution);
  assert.equal((await f.attempts.getForGeneration(graph.id, f.verify.id, 1))?.status, 'failed');
  assert.equal((await f.attempts.getForGeneration(graph.id, f.verify.id, 2))?.status, 'succeeded');
  assert.ok(graph.tasks.find(task => task.id === f.verify.id)?.dependencies.includes(repair.id));
  const restarted = new ObjectiveGoalLoopService(f.graphs, { executeWave: f.runner }, f.recovery, f.checkpoints);
  assert.equal((await restarted.status(graph.id)).run?.state, 'completed');
}));

test('repair budget exhausted stops without additional repair tasks', async t => runWithWorkSession(session, async () => {
  const f = await fixture(t);
  f.setFailures(3);
  await f.loop.start(f.objective.id, { maxRepairs: 1, repairRules: f.rules });
  const result = await settled(f.loop, f.objective.id);
  assert.equal(result.state, 'blocked', result.reason);
  assert.equal(result.repairs, 1);
  assert.equal((await f.graphs.get(f.objective.id)).tasks.length, 3);
}));

test('missing failed workflow evidence cannot authorize repair', async t => runWithWorkSession(session, async () => {
  const f = await fixture(t);
  f.disableEvidence();
  await f.loop.start(f.objective.id, { maxRepairs: 1, repairRules: f.rules });
  const result = await settled(f.loop, f.objective.id);
  assert.equal(result.state, 'blocked', result.reason);
  assert.equal(result.repairs, 0);
}));

test('graph success without durable selected verification evidence does not complete goal', async t => runWithWorkSession(session, async () => {
  const f = await fixture(t);
  f.setFailures(0); f.disableEvidence();
  await f.loop.start(f.objective.id, { acceptanceTaskIds: [f.verify.id] });
  const result = await settled(f.loop, f.objective.id);
  assert.equal(result.state, 'blocked', result.reason);
  assert.match(result.reason!, /evidence/);
}));

test('hardware verification and original production path cannot be approved for automatic repair', async t => runWithWorkSession(session, async () => {
  const hardware = await fixture(t, 'firmware.build_flash');
  await assert.rejects(hardware.loop.start(hardware.objective.id, { maxRepairs: 1, repairRules: hardware.rules }), /GOAL_VERIFICATION_NOT_ALLOWED/);
  const original = await fixture(t, 'firmware.build', 'original');
  await assert.rejects(original.loop.start(original.objective.id, { maxRepairs: 1, repairRules: original.rules }), /GOAL_VERIFICATION_OUTSIDE_WORKTREE/);
}));

test('graph repair transaction rejects stale plan and preserves failed generation', async t => runWithWorkSession(session, async () => {
  const f = await fixture(t);
  await f.runner(f.objective.id); await f.runner(f.objective.id);
  const graph = await f.graphs.get(f.objective.id);
  await assert.rejects(f.graphs.insertGoalRepair(graph.id, 'invalid', f.verify.id, f.impl.id, 'attempt'), /GOAL_PLAN_CHANGED/);
  assert.equal(goalPlanIdentity(await f.graphs.get(graph.id)), goalPlanIdentity(graph));
}));

test('checkpoint from interrupted runtime is reported but never automatically replays', async t => runWithWorkSession(session, async () => {
  const f = await fixture(t);
  const key = JSON.stringify(['owner', session, f.objective.id]);
  await f.checkpoints.save(key, { runId: 'previous-run', objectiveId: f.objective.id, state: 'running', waves: 1, maxWaves: 8,
    repairs: 0, maxRepairs: 0, repairTaskIds: [], acceptanceTaskIds: [], planHash: 'test', startedAt: new Date().toISOString(), deadlineAt: new Date().toISOString() });
  assert.equal((await f.loop.status(f.objective.id)).run?.state, 'interrupted');
  assert.equal((await f.graphs.get(f.objective.id)).tasks[0]?.status, 'ready');
  await assert.rejects(runWithWorkSession('other-session', () => f.loop.status(f.objective.id)), /Unknown Work Objective/);
}));

test('verification before a later source edit is stale even if both tasks succeeded', async t => runWithWorkSession(session, async () => {
  const f = await fixture(t);
  f.setFailures(0);
  const late = await f.graphs.addTask(f.objective.id, { title: 'Late source edit', dependencies: [f.verify.id],
    concurrency: { operation: 'source.edit', key: 'isolated' },
    execution: { kind: 'worker-provider', providerId: 'codex-local' } });
  await f.loop.start(f.objective.id, { acceptanceTaskIds: [f.verify.id] });
  const result = await settled(f.loop, f.objective.id);
  assert.equal(result.state, 'blocked', result.reason);
  assert.match(result.reason!, /stale/);
  assert.equal((await f.graphs.get(f.objective.id)).tasks.find(t => t.id === late.id)?.status, 'succeeded');
}));

test('adaptive repair requires write scope in addition to execute authority', async t => runWithWorkSession(session, async () => {
  const f = await fixture(t);
  await assert.rejects(runAsPrincipal({ id: 'owner', type: 'test', scopes: ['workstation.execute'], authenticated: true },
    () => f.loop.start(f.objective.id, { maxRepairs: 1, repairRules: f.rules })), /lacks required scope/);
}));

test('runtime restart resumes checkpoint with original repair and wave budget, without replay', async t => runWithWorkSession(session, async () => {
  const f = await fixture(t);
  await f.runner(f.objective.id);
  const graph = await f.graphs.get(f.objective.id);
  const key = JSON.stringify(['owner', session, graph.id]);
  const deadlineAt = new Date(Date.now() + 60_000).toISOString();
  await f.checkpoints.save(key, { runId: 'existing-run', objectiveId: graph.id, state: 'running', waves: 1, maxWaves: 4,
    repairs: 0, maxRepairs: 1, repairTaskIds: [], acceptanceTaskIds: [f.verify.id], planHash: goalPlanIdentity(graph),
    execution: { rules: f.rules, waveOptions: { limit: 64, maxParallel: 1 } }, events: [],
    startedAt: new Date().toISOString(), deadlineAt });
  const restarted = new ObjectiveGoalLoopService(f.graphs, { executeWave: f.runner }, f.recovery, f.checkpoints);
  assert.equal((await restarted.status(graph.id)).run?.state, 'interrupted');
  await assert.rejects(restarted.start(graph.id), /GOAL_RESUME_REQUIRED/);
  const resumed = await restarted.resume(graph.id, 'existing-run');
  assert.equal(resumed.deadlineAt, deadlineAt);
  const result = await settled(restarted, graph.id);
  assert.equal(result.state, 'completed', result.reason);
  assert.equal(result.waves, 4);
  assert.equal(result.repairs, 1);
  assert.equal(result.runId, 'existing-run');
  assert.equal((await f.attempts.list({ objectiveId: graph.id })).length, 4);
}));

test('resume rejects exhausted deadline and malformed checkpoint budget', async t => runWithWorkSession(session, async () => {
  const f = await fixture(t);
  const graph = await f.graphs.get(f.objective.id);
  const key = JSON.stringify(['owner', session, graph.id]);
  const at = new Date(Date.now() - 60_000).toISOString();
  const record = { runId: 'expired-run', objectiveId: graph.id, state: 'paused' as const, waves: 1, maxWaves: 2,
    repairs: 0, maxRepairs: 0, repairTaskIds: [], acceptanceTaskIds: [], planHash: goalPlanIdentity(graph),
    execution: { rules: [], waveOptions: { limit: 64, maxParallel: 1 } }, events: [],
    startedAt: at, deadlineAt: at };
  await f.checkpoints.save(key, record);
  await assert.rejects(f.loop.resume(graph.id, record.runId), /GOAL_BUDGET_EXHAUSTED/);
  await assert.rejects(f.checkpoints.save(key, { ...record, waves: 3 }), /GOAL_CHECKPOINT_INVALID/);
}));

test('atomic dispatch guard rejects changed plan before task starts', async t => runWithWorkSession(session, async () => {
  const f = await fixture(t);
  const original = await f.graphs.get(f.objective.id);
  await f.graphs.addTask(original.id, { title: 'External task' });
  await assert.rejects(f.graphs.startTask(original.id, f.impl.id, { planHash: goalPlanIdentity(original) }), /GOAL_PLAN_CHANGED_AT_DISPATCH/);
  assert.equal((await f.graphs.get(original.id)).tasks[0]?.status, 'ready');
  await assert.rejects(f.graphs.startTask(original.id, f.impl.id, { taskIdentity: 'stale-binding' }), /TASK_BINDING_CHANGED_AT_DISPATCH/);
}));
