import assert from 'node:assert/strict';
import test from 'node:test';
import { ObjectiveGoalLoopService } from '../src/objective-goal-loop.js';
import type { ObjectiveWaveExecutionResult } from '../src/objective-wave-execution.js';
import type { WorkObjective, WorkTask } from '../src/task-graph.js';

function fixture() {
  const tasks: WorkTask[] = ['a', 'b'].map((id, i) => ({
    version: 1, id, objectiveId: 'objective', sequence: i + 1, generation: 1,
    title: id, priority: 0, status: i ? 'pending' : 'ready', dependencies: i ? ['a'] : [],
    concurrency: {}, execution: { kind: 'worker-provider', providerId: 'codex-local' },
    createdAt: '2026-12-14', updatedAt: '2026-12-14'
  }));
  const graph: WorkObjective = {
    version: 1, id: 'objective', principalId: 'owner', workSessionId: 'session',
    name: 'Goal', objective: 'Implement and verify', status: 'active',
    createdAt: '2026-12-14', updatedAt: '2026-12-14', tasks
  };
  const runner = async (_id: string): Promise<ObjectiveWaveExecutionResult> => {
    const t = graph.tasks.find(t => t.status === 'ready');
    if (t) {
      t.status = 'succeeded';
      const next = graph.tasks.find(t => t.status === 'pending');
      if (next) next.status = 'ready';
      else graph.status = 'succeeded';
    }
    return { objectiveId: graph.id, selectedTaskIds: t ? [t.id] : [],
      serializedWorkerTask: true, results: t ? [{ taskId: t.id, title: t.title, status: t.status }] : [],
      objectiveStatus: graph.status, remainingReady: graph.tasks.filter(t => t.status === 'ready').length,
      authority: 'bounded-wave-execution', note: 'test' };
  };
  return { graph, runner, reader: { get: async () => structuredClone(graph) } };
}

async function settled(service: ObjectiveGoalLoopService) {
  for (let i = 0; i < 100; i++) {
    const status = await service.status('objective');
    if (status.run && !status.settling && !['running', 'pausing'].includes(status.run.state)) return status.run;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  throw new Error('Goal did not settle');
}

test('goal automatically runs dependent waves and completes without another caller turn', async () => {
  const f = fixture();
  const service = new ObjectiveGoalLoopService(f.reader, { executeWave: f.runner });
  await service.start(f.graph.id);
  const result = await settled(service);
  assert.equal(result.state, 'completed');
  assert.equal(result.waves, 2);
});

test('goal budget limits dispatch and allows explicit resume', async () => {
  const f = fixture();
  const service = new ObjectiveGoalLoopService(f.reader, { executeWave: f.runner });
  await service.start(f.graph.id, { maxWaves: 1 });
  assert.equal((await settled(service)).state, 'budget-exhausted');
  assert.equal(f.graph.tasks[1]!.status, 'ready');
  await service.start(f.graph.id);
  assert.equal((await settled(service)).state, 'completed');
});

test('goal stops if the approved graph is modified', async () => {
  const f = fixture();
  const service = new ObjectiveGoalLoopService(f.reader, { executeWave: async id => {
    const result = await f.runner(id);
    f.graph.tasks[1]!.title = 'changed';
    return result;
  } });
  await service.start(f.graph.id);
  assert.equal((await settled(service)).state, 'blocked');
  assert.equal(f.graph.tasks[1]!.status, 'ready');
});

test('goal pauses after in-flight wave and deduplicates concurrent start', async () => {
  const f = fixture();
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const service = new ObjectiveGoalLoopService(f.reader, { executeWave: async id => {
    entered(); await gate; return f.runner(id);
  } });
  const first = await service.start(f.graph.id);
  await ready;
  assert.equal((await service.start(f.graph.id)).runId, first.runId);
  await service.pause(f.graph.id);
  release();
  assert.equal((await settled(service)).state, 'paused');
  assert.equal(f.graph.tasks[1]!.status, 'ready');
});

test('goal blocks on unsuccessful attempt instead of blind retry', async () => {
  const f = fixture();
  const service = new ObjectiveGoalLoopService(f.reader, { executeWave: async id => {
    const wave = await f.runner(id);
    f.graph.tasks[0]!.status = 'failed';
    f.graph.status = 'failed';
    wave.results[0]!.status = 'failed';
    return wave;
  } });
  await service.start(f.graph.id);
  const result = await settled(service);
  assert.equal(result.state, 'blocked');
  assert.equal(result.waves, 1);
});

test('goal rejects empty or unbound plans and invalid budgets', async () => {
  const f = fixture();
  const service = new ObjectiveGoalLoopService(f.reader, { executeWave: f.runner });
  await assert.rejects(service.start(f.graph.id, { maxWaves: 0 }), /out of bounds/);
  delete f.graph.tasks[0]!.execution;
  await assert.rejects(service.start(f.graph.id), /GOAL_PLAN_REQUIRED/);
  f.graph.tasks = [];
  await assert.rejects(service.start(f.graph.id), /GOAL_PLAN_REQUIRED/);
});

test('goal status respects graph owner checks', async () => {
  const f = fixture();
  const service = new ObjectiveGoalLoopService({ get: async () => { throw new Error('not owned'); } }, { executeWave: f.runner });
  await assert.rejects(service.start(f.graph.id), /not owned/);
  await assert.rejects(service.status(f.graph.id), /not owned/);
  await assert.rejects(service.pause(f.graph.id), /not owned/);
});

test('goal stops when wave claims success but selected task has no durable progress', async () => {
  const f = fixture();
  const service = new ObjectiveGoalLoopService(f.reader, { executeWave: async () => ({
    objectiveId: f.graph.id, selectedTaskIds: ['a'], serializedWorkerTask: true,
    results: [{ taskId: 'a', title: 'a', status: 'succeeded' }], objectiveStatus: 'active',
    remainingReady: 1, authority: 'bounded-wave-execution', note: 'false report'
  }) });
  await service.start(f.graph.id, { maxWaves: 5 });
  const result = await settled(service);
  assert.equal(result.state, 'blocked');
  assert.match(result.reason!, /GOAL_NO_PROGRESS/);
  assert.equal(result.waves, 1);
});

test('resume preserves run ID, original deadline, counters and event sequence', async () => {
  const f = fixture();
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const service = new ObjectiveGoalLoopService(f.reader, { executeWave: async id => {
    entered(); await gate; return f.runner(id);
  } });
  const first = await service.start(f.graph.id, { maxWaves: 2, maxMinutes: 20 });
  await ready;
  await service.pause(f.graph.id);
  release();
  const paused = await settled(service);
  assert.equal(paused.state, 'paused');
  assert.equal(paused.waves, 1);
  await assert.rejects(service.resume(f.graph.id, 'wrong'), /GOAL_RUN_MISMATCH/);
  await assert.rejects(service.start(f.graph.id), /GOAL_RESUME_REQUIRED/);
  const resumed = await service.resume(f.graph.id, first.runId);
  assert.equal(resumed.runId, first.runId);
  assert.equal(resumed.deadlineAt, first.deadlineAt);
  assert.equal(resumed.waves, 1);
  const done = await settled(service);
  assert.equal(done.state, 'completed');
  assert.equal(done.waves, 2);
  assert.deepEqual(done.events?.map(e => e.sequence), done.events?.map((_, i) => i + 1));
  assert.ok(done.events?.some(e => e.kind === 'resumed'));
});

test('resume refuses changed approved plan', async () => {
  const f = fixture();
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const service = new ObjectiveGoalLoopService(f.reader, { executeWave: async id => {
    entered(); await gate; return f.runner(id);
  } });
  const first = await service.start(f.graph.id);
  await ready; await service.pause(f.graph.id); release();
  await settled(service);
  f.graph.tasks[1]!.title = 'changed';
  await assert.rejects(service.resume(f.graph.id, first.runId), /GOAL_PLAN_CHANGED/);
});
