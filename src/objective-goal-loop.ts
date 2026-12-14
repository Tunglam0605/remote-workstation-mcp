import { randomUUID } from 'node:crypto';
import type { ObjectiveWaveExecutionInput, ObjectiveWaveExecutionResult } from './objective-wave-execution.js';
import type { WorkObjective } from './task-graph.js';

export type GoalLoopState = 'running' | 'pausing' | 'paused' | 'completed' | 'blocked' | 'budget-exhausted' | 'error';

export interface GoalLoopOptions extends ObjectiveWaveExecutionInput {
  maxWaves?: number;
  maxMinutes?: number;
}

export interface GoalLoopStatus {
  runId: string;
  objectiveId: string;
  state: GoalLoopState;
  waves: number;
  maxWaves: number;
  startedAt: string;
  deadlineAt: string;
  endedAt?: string;
  reason?: string;
  lastWave?: ObjectiveWaveExecutionResult;
}

interface GraphReader {
  get(objectiveId: string): Promise<WorkObjective>;
}

interface WaveRunner {
  executeWave(objectiveId: string, input: ObjectiveWaveExecutionInput, allowedGenerations?: ReadonlyMap<string, number>): Promise<ObjectiveWaveExecutionResult>;
}

function bounded(value: number | undefined, fallback: number, min: number, max: number, name: string): number {
  const n = value ?? fallback;
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(name + ' out of bounds.');
  return n;
}

// Only an explicitly approved graph may be executed. Mutable progress fields are excluded.
function planIdentity(graph: WorkObjective): string {
  return JSON.stringify([graph.objective, graph.tasks.map(t => [
    t.id, t.generation, t.title, t.description, t.priority, t.dependencies, t.concurrency, t.execution, t.planning
  ])]);
}

function key(graph: WorkObjective): string {
  return JSON.stringify([graph.principalId, graph.workSessionId, graph.id]);
}

export class ObjectiveGoalLoopService {
  private readonly runs = new Map<string, GoalLoopStatus>();

  constructor(private readonly graphs: GraphReader, private readonly waves: WaveRunner) {}

  async start(objectiveId: string, options: GoalLoopOptions = {}): Promise<GoalLoopStatus> {
    const maxWaves = bounded(options.maxWaves, 32, 1, 128, 'maxWaves');
    const maxMinutes = bounded(options.maxMinutes, 60, 1, 240, 'maxMinutes');
    const limit = bounded(options.limit, 64, 1, 64, 'limit');
    const maxParallel = bounded(options.maxParallel, 1, 1, 4, 'maxParallel');
    const graph = await this.graphs.get(objectiveId); // Owner + session checked by TaskGraphStore.
    const k = key(graph);
    const previous = this.runs.get(k);
    if (previous && ['running', 'pausing'].includes(previous.state)) return structuredClone(previous);
    if (!graph.tasks.length || graph.tasks.some(t => t.status !== 'succeeded' && !t.execution)) {
      throw new Error('GOAL_PLAN_REQUIRED: decompose the objective into executable tasks before starting.');
    }
    if (graph.tasks.some(t => t.status === 'running')) throw new Error('GOAL_TASK_ACTIVE: wait for existing attempts to settle.');
    if (this.runs.size >= 128 && !previous) {
      const removable = [...this.runs].find(([, r]) => !['running', 'pausing'].includes(r.state));
      if (!removable) throw new Error('GOAL_CAPACITY: too many active goal loops.');
      this.runs.delete(removable[0]);
    }
    const now = Date.now();
    const run: GoalLoopStatus = {
      runId: randomUUID(), objectiveId, state: 'running', waves: 0, maxWaves,
      startedAt: new Date(now).toISOString(),
      deadlineAt: new Date(now + maxMinutes * 60_000).toISOString()
    };
    this.runs.set(k, run);
    const allowed = new Map(graph.tasks.map(t => [t.id, t.generation]));
    // Keep the existing authenticated AsyncLocalStorage context, like detached task dispatch.
    void Promise.resolve().then(() => this.drive(run, planIdentity(graph), allowed, { limit, maxParallel }))
      .catch(error => this.finish(run, 'error', String(error).slice(0, 1024)));
    return structuredClone(run);
  }

  async status(objectiveId: string) {
    const graph = await this.graphs.get(objectiveId);
    const run = this.runs.get(key(graph));
    return { objectiveId, objectiveStatus: graph.status, run: run ? structuredClone(run) : null,
      note: 'Task Graph and Task Attempts are durable. Loop control is runtime-local; after restart inspect attempts and explicitly start again.' };
  }

  async pause(objectiveId: string) {
    const graph = await this.graphs.get(objectiveId);
    const run = this.runs.get(key(graph));
    if (run?.state === 'running') run.state = 'pausing';
    return { objectiveId, run: run ? structuredClone(run) : null,
      note: 'Pause prevents the next wave; in-flight work is not preempted. Use existing task cancellation if necessary.' };
  }

  private pauseRequested(run: GoalLoopStatus): boolean { return run.state === 'pausing'; }

  private finish(run: GoalLoopStatus, state: GoalLoopState, reason: string): void {
    run.state = state;
    run.reason = reason;
    run.endedAt = new Date().toISOString();
  }

  private async drive(run: GoalLoopStatus, approvedPlan: string, allowed: ReadonlyMap<string, number>, options: ObjectiveWaveExecutionInput): Promise<void> {
    while (true) {
      const graph = await this.graphs.get(run.objectiveId);
      if (this.pauseRequested(run)) return this.finish(run, 'paused', 'Pause requested.');
      if (planIdentity(graph) !== approvedPlan) return this.finish(run, 'blocked', 'Task plan changed; explicit restart required.');
      if (graph.status === 'succeeded') return this.finish(run, 'completed', 'All approved graph tasks succeeded; semantic acceptance requires explicit verification tasks.');
      if (graph.status === 'failed' || graph.status === 'blocked' || graph.tasks.some(t => t.status === 'cancelled' || t.status === 'running')) {
        return this.finish(run, 'blocked', 'Failed, cancelled, blocked or externally running task; inspect attempts before restarting.');
      }
      if (run.waves >= run.maxWaves || Date.now() >= Date.parse(run.deadlineAt)) {
        return this.finish(run, 'budget-exhausted', 'Wave or elapsed-time budget reached; no new wave dispatched.');
      }
      run.waves++;
      const wave = await this.waves.executeWave(run.objectiveId, options, allowed);
      run.lastWave = wave;
      if (this.pauseRequested(run)) return this.finish(run, 'paused', 'Pause requested.');
      if (!wave.selectedTaskIds.length || wave.results.some(t => t.status !== 'succeeded')) {
        return this.finish(run, 'blocked', 'No scheduler-ready work or unsuccessful attempt; inspect scheduler and attempts.');
      }
    }
  }
}
