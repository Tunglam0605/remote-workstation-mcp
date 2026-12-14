import { randomUUID } from 'node:crypto';
import { goalPlanIdentity, type GoalRepairRule } from './goal-plan-contract.js';
import type { GoalEvidence, GoalRecoveryService } from './goal-recovery.js';
import type { GoalCheckpointStore } from './goal-checkpoint-store.js';
import type { ObjectiveWaveExecutionInput, ObjectiveWaveExecutionResult } from './objective-wave-execution.js';
import type { WorkObjective } from './task-graph.js';

export type GoalLoopState = 'running' | 'pausing' | 'paused' | 'completed' | 'blocked' | 'budget-exhausted' | 'interrupted' | 'error';

export interface GoalLoopOptions extends ObjectiveWaveExecutionInput {
  maxWaves?: number;
  maxMinutes?: number;
  maxRepairs?: number;
  repairRules?: GoalRepairRule[];
  acceptanceTaskIds?: string[];
}

export interface GoalLoopStatus {
  runId: string;
  objectiveId: string;
  state: GoalLoopState;
  waves: number;
  maxWaves: number;
  repairs: number;
  maxRepairs: number;
  repairTaskIds: string[];
  acceptanceTaskIds: string[];
  evidence?: GoalEvidence[];
  planHash: string;
  startedAt: string;
  deadlineAt: string;
  endedAt?: string;
  reason?: string;
  lastWave?: ObjectiveWaveExecutionResult;
}

interface GraphReader { get(objectiveId: string): Promise<WorkObjective>; }
interface WaveRunner {
  executeWave(objectiveId: string, input: ObjectiveWaveExecutionInput, allowedGenerations?: ReadonlyMap<string, number>): Promise<ObjectiveWaveExecutionResult>;
}
type Recovery = Pick<GoalRecoveryService, 'validate' | 'repair' | 'accept'>;
type Checkpoints = Pick<GoalCheckpointStore, 'load' | 'save'>;

function bounded(value: number | undefined, fallback: number, min: number, max: number, name: string): number {
  const n = value ?? fallback;
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(name + ' out of bounds.');
  return n;
}

function key(graph: WorkObjective): string {
  return JSON.stringify([graph.principalId, graph.workSessionId, graph.id]);
}

export class ObjectiveGoalLoopService {
  private readonly runs = new Map<string, GoalLoopStatus>();
  private readonly starting = new Set<string>();

  constructor(private readonly graphs: GraphReader, private readonly waves: WaveRunner,
    private readonly recovery?: Recovery, private readonly checkpoints?: Checkpoints) {}

  async start(objectiveId: string, options: GoalLoopOptions = {}): Promise<GoalLoopStatus> {
    const maxWaves = bounded(options.maxWaves, 32, 1, 128, 'maxWaves');
    const maxMinutes = bounded(options.maxMinutes, 60, 1, 240, 'maxMinutes');
    const limit = bounded(options.limit, 64, 1, 64, 'limit');
    const maxParallel = bounded(options.maxParallel, 1, 1, 4, 'maxParallel');
    const maxRepairs = bounded(options.maxRepairs, 0, 0, 8, 'maxRepairs');
    const rules = structuredClone(options.repairRules ?? []);
    const acceptanceTaskIds = [...new Set([...(options.acceptanceTaskIds ?? []), ...rules.map(r => r.verificationTaskId)])];
    if (rules.length > 16 || acceptanceTaskIds.length > 32 || new Set(rules.map(r => r.verificationTaskId)).size !== rules.length) throw new Error('GOAL_RULES_INVALID');
    if (maxRepairs > 0 && !rules.length) throw new Error('GOAL_REPAIR_RULE_REQUIRED');
    if ((rules.length || acceptanceTaskIds.length) && !this.recovery) throw new Error('GOAL_RECOVERY_UNAVAILABLE');
    const graph = await this.graphs.get(objectiveId);
    const k = key(graph);
    const previous = this.runs.get(k);
    if (previous && ['running', 'pausing'].includes(previous.state)) return structuredClone(previous);
    if (this.starting.has(k)) throw new Error('GOAL_START_IN_PROGRESS');
    this.starting.add(k);
    try {
      if (!graph.tasks.length || graph.tasks.some(t => t.status !== 'succeeded' && !t.execution)) throw new Error('GOAL_PLAN_REQUIRED: decompose the objective into executable tasks before starting.');
      if (graph.tasks.some(t => t.status === 'running')) throw new Error('GOAL_TASK_ACTIVE: wait for existing attempts to settle.');
      if (rules.length || acceptanceTaskIds.length) await this.recovery!.validate(graph, rules, acceptanceTaskIds);
      if (goalPlanIdentity(await this.graphs.get(objectiveId)) !== goalPlanIdentity(graph)) throw new Error('GOAL_PLAN_CHANGED');
      if (this.runs.size >= 128 && !previous) {
        const removable = [...this.runs].find(([, r]) => !['running', 'pausing'].includes(r.state));
        if (!removable) throw new Error('GOAL_CAPACITY: too many active goal loops.');
        this.runs.delete(removable[0]);
      }
      const now = Date.now();
      const persisted = previous ?? await this.checkpoints?.load(k);
      // Retain evidence freshness requirements across explicit restarts; never silently weaken them.
      const requiredIds = [...new Set([...(persisted?.acceptanceTaskIds ?? []), ...acceptanceTaskIds])];
      if (requiredIds.length && !this.recovery) throw new Error('GOAL_RECOVERY_UNAVAILABLE');
      if (requiredIds.length) await this.recovery!.validate(graph, rules, requiredIds);
      const run: GoalLoopStatus = {
        runId: randomUUID(), objectiveId, state: 'running', waves: 0, maxWaves,
        repairs: 0, maxRepairs, repairTaskIds: [...(persisted?.repairTaskIds ?? [])],
        acceptanceTaskIds: requiredIds, planHash: goalPlanIdentity(graph),
        startedAt: new Date(now).toISOString(), deadlineAt: new Date(now + maxMinutes * 60_000).toISOString()
      };
      await this.checkpoints?.save(k, run);
      this.runs.set(k, run);
      void Promise.resolve().then(() => this.drive(k, run, rules, { limit, maxParallel }))
        .catch(async error => {
          try { await this.finish(k, run, 'error', String(error).slice(0, 1024)); }
          catch { run.state = 'error'; run.reason = 'GOAL_CHECKPOINT_WRITE_FAILED'; }
        });
      return structuredClone(run);
    } finally { this.starting.delete(k); }
  }

  async status(objectiveId: string) {
    const graph = await this.graphs.get(objectiveId);
    const k = key(graph);
    let run = this.runs.get(k);
    if (!run) {
      run = await this.checkpoints?.load(k);
      if (run && ['running', 'pausing'].includes(run.state)) {
        run = { ...run, state: 'interrupted', endedAt: new Date().toISOString(), reason: 'Runtime restarted. Inspect durable attempts and explicitly restart; no automatic replay.' };
      }
    }
    return { objectiveId, objectiveStatus: graph.status, run: run ? structuredClone(run) : null,
      note: 'Task Graph, Task Attempts and goal checkpoints are durable. Runtime restart requires explicit restart; no automatic replay.' };
  }

  async pause(objectiveId: string) {
    const graph = await this.graphs.get(objectiveId);
    const k = key(graph);
    const run = this.runs.get(k);
    if (run?.state === 'running') {
      run.state = 'pausing';
      await this.checkpoints?.save(k, run);
    }
    return { objectiveId, run: run ? structuredClone(run) : null,
      note: 'Pause prevents the next wave; in-flight work is not preempted. Use existing task cancellation if necessary.' };
  }

  private pauseRequested(run: GoalLoopStatus): boolean { return run.state === 'pausing'; }
  private budgetExhausted(run: GoalLoopStatus): boolean { return run.waves >= run.maxWaves || Date.now() >= Date.parse(run.deadlineAt); }

  private async finish(k: string, run: GoalLoopStatus, state: GoalLoopState, reason: string): Promise<void> {
    run.state = state;
    run.reason = reason;
    run.endedAt = new Date().toISOString();
    await this.checkpoints?.save(k, run);
  }

  private async drive(k: string, run: GoalLoopStatus, rules: GoalRepairRule[], options: ObjectiveWaveExecutionInput): Promise<void> {
    while (true) {
      const graph = await this.graphs.get(run.objectiveId);
      if (this.pauseRequested(run)) return this.finish(k, run, 'paused', 'Pause requested.');
      if (goalPlanIdentity(graph) !== run.planHash) return this.finish(k, run, 'blocked', 'Task plan changed; explicit restart required.');
      if (graph.status === 'succeeded') {
        if (run.acceptanceTaskIds.length) {
          const evidence = await this.recovery!.accept(graph, run.acceptanceTaskIds, run.repairTaskIds);
          if (!evidence) return this.finish(k, run, 'blocked', 'Missing or stale deterministic verification evidence.');
          run.evidence = evidence;
        }
        if (goalPlanIdentity(await this.graphs.get(run.objectiveId)) !== run.planHash) return this.finish(k, run, 'blocked', 'Task plan changed during acceptance.');
        if (this.pauseRequested(run)) return this.finish(k, run, 'paused', 'Pause requested.');
        return this.finish(k, run, 'completed', run.acceptanceTaskIds.length ? 'All graph tasks succeeded and selected software verification evidence is current.' : 'All approved graph tasks succeeded; semantic acceptance requires explicit verification tasks.');
      }
      if (this.budgetExhausted(run)) return this.finish(k, run, 'budget-exhausted', 'Wave or elapsed-time budget reached; no new wave dispatched.');
      if (graph.status === 'failed') {
        if (!this.recovery || !rules.length || run.repairs >= run.maxRepairs) return this.finish(k, run, 'blocked', 'Failed task or repair budget exhausted.');
        const beforeIds = new Set(graph.tasks.map(t => t.id));
        const revised = await this.recovery.repair(graph, run.planHash, rules);
        if (!revised) return this.finish(k, run, 'blocked', 'Failure is outside the approved software repair rules or lacks durable evidence.');
        run.repairs++;
        run.repairTaskIds.push(...revised.tasks.filter(t => !beforeIds.has(t.id)).map(t => t.id));
        run.planHash = goalPlanIdentity(revised);
        await this.checkpoints?.save(k, run);
        continue;
      }
      if (graph.status === 'blocked' || graph.tasks.some(t => t.status === 'cancelled' || t.status === 'running')) return this.finish(k, run, 'blocked', 'Blocked, cancelled or externally running task; inspect attempts.');
      run.waves++;
      await this.checkpoints?.save(k, run);
      if (this.pauseRequested(run)) return this.finish(k, run, 'paused', 'Pause requested.');
      const allowed = new Map(graph.tasks.map(t => [t.id, t.generation]));
      const wave = await this.waves.executeWave(run.objectiveId, options, allowed);
      run.lastWave = wave;
      await this.checkpoints?.save(k, run);
      if (this.pauseRequested(run)) return this.finish(k, run, 'paused', 'Pause requested.');
      if (!wave.selectedTaskIds.length || (wave.results.some(t => t.status !== 'succeeded') && wave.objectiveStatus !== 'failed')) return this.finish(k, run, 'blocked', 'No scheduler-ready work or unsuccessful attempt; inspect scheduler and attempts.');
    }
  }
}
