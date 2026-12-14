import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { atomicRenameWithRetry } from './task-attempt-store.js';
import { setupConfigDir } from './setup/settings.js';
import type { GoalLoopStatus } from './objective-goal-loop.js';

const STATES = new Set(['running', 'pausing', 'paused', 'completed', 'blocked', 'budget-exhausted', 'interrupted', 'error']);
const EVENT_KINDS = new Set(['started', 'resumed', 'pause-requested', 'wave-reserved', 'wave-finished', 'repair-inserted', 'terminal']);
const MAX_BYTES = 1024 * 1024;

function integer(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}
function id(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && !value.includes('\0');
}
function ids(value: unknown, max: number): value is string[] {
  return Array.isArray(value) && value.length <= max && value.every(id) && new Set(value).size === value.length;
}
function time(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

// A checkpoint stores evidence of prior orchestration, never authority.
function validate(key: string, raw: unknown): GoalLoopStatus {
  if (!raw || typeof raw !== 'object') throw new Error('GOAL_CHECKPOINT_INVALID');
  const envelope = raw as { version?: unknown; key?: unknown; run?: GoalLoopStatus };
  const run = envelope.run;
  const objectiveId = (JSON.parse(key) as string[])[2];
  if (envelope.version !== 1 || envelope.key !== key || !run || !id(run.runId) || run.objectiveId !== objectiveId
    || !STATES.has(run.state) || !integer(run.maxWaves, 1, 128) || !integer(run.waves, 0, run.maxWaves)
    || !integer(run.maxRepairs, 0, 8) || !integer(run.repairs, 0, run.maxRepairs)
    || !ids(run.repairTaskIds, 5000) || !ids(run.acceptanceTaskIds, 32)
    || !time(run.startedAt) || !time(run.deadlineAt) || Date.parse(run.deadlineAt) < Date.parse(run.startedAt)
    || typeof run.planHash !== 'string' || !run.planHash.length || run.planHash.length > 128) throw new Error('GOAL_CHECKPOINT_INVALID');

  if (run.execution !== undefined) {
    const ex = run.execution;
    if (!ex || !/^[a-f0-9]{64}$/.test(run.planHash) || !ex.waveOptions
      || !integer(ex.waveOptions.limit, 1, 64) || !integer(ex.waveOptions.maxParallel, 1, 4)
      || !Array.isArray(ex.rules) || ex.rules.length > 16
      || !ex.rules.every(r => r && id(r.verificationTaskId) && id(r.templateTaskId) && run.acceptanceTaskIds.includes(r.verificationTaskId))
      || new Set(ex.rules.map(r => r.verificationTaskId)).size !== ex.rules.length
      || (run.maxRepairs > 0 && !ex.rules.length)) throw new Error('GOAL_CHECKPOINT_INVALID_EXECUTION');
  }
  if (run.events !== undefined && (!Array.isArray(run.events) || run.events.length > 256
    || !run.events.every((e, i, all) => e && integer(e.sequence, 1, Number.MAX_SAFE_INTEGER)
      && (i === 0 || e.sequence === all[i - 1]!.sequence + 1)
      && time(e.at) && EVENT_KINDS.has(e.kind) && integer(e.waves, 0, run.waves)
      && integer(e.repairs, 0, run.repairs) && ids(e.taskIds, 64)))) throw new Error('GOAL_CHECKPOINT_INVALID_EVENTS');
  return run;
}

// Single authoritative runtime: serialize reads and atomic replacements within this process.
export class GoalCheckpointStore {
  private tail: Promise<void> = Promise.resolve();
  constructor(private readonly root = path.join(setupConfigDir(), 'goal-checkpoints')) {}
  private file(key: string): string { return path.join(this.root, createHash('sha256').update(key).digest('hex') + '.json'); }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  load(key: string): Promise<GoalLoopStatus | undefined> {
    return this.serialize(async () => {
      try {
        const file = this.file(key);
        if ((await fs.stat(file)).size > MAX_BYTES) throw new Error('GOAL_CHECKPOINT_TOO_LARGE');
        return validate(key, JSON.parse(await fs.readFile(file, 'utf8')));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      }
    });
  }

  save(key: string, run: GoalLoopStatus): Promise<void> {
    const record = JSON.stringify({ version: 1, key, run }) + '\n';
    return this.serialize(async () => {
      if (Buffer.byteLength(record, 'utf8') > MAX_BYTES) throw new Error('GOAL_CHECKPOINT_TOO_LARGE');
      validate(key, JSON.parse(record));
      await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
      const dest = this.file(key);
      const tmp = dest + '.' + randomUUID() + '.tmp';
      try {
        await fs.writeFile(tmp, record, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await atomicRenameWithRetry(tmp, dest);
      } finally { await fs.rm(tmp, { force: true }).catch(() => undefined); }
    });
  }
}
