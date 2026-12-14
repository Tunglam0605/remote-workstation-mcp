import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { atomicRenameWithRetry } from './task-attempt-store.js';
import { setupConfigDir } from './setup/settings.js';
import type { GoalLoopStatus } from './objective-goal-loop.js';

// One latest checkpoint per owner/session/objective. Never grants authority or auto-resumes.
export class GoalCheckpointStore {
  private tail: Promise<void> = Promise.resolve();
  constructor(private readonly root = path.join(setupConfigDir(), 'goal-checkpoints')) {}
  private file(key: string): string { return path.join(this.root, createHash('sha256').update(key).digest('hex') + '.json'); }

  async load(key: string): Promise<GoalLoopStatus | undefined> {
    await this.tail;
    try {
      const raw = JSON.parse(await fs.readFile(this.file(key), 'utf8'));
      if (raw.version !== 1 || raw.key !== key || typeof raw.run?.runId !== 'string' || typeof raw.run?.state !== 'string') throw new Error('GOAL_CHECKPOINT_INVALID');
      return raw.run as GoalLoopStatus;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  save(key: string, run: GoalLoopStatus): Promise<void> {
    const record = JSON.stringify({ version: 1, key, run }) + '\n';
    const write = this.tail.then(async () => {
      await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
      const dest = this.file(key);
      const tmp = dest + '.' + randomUUID() + '.tmp';
      try {
        await fs.writeFile(tmp, record, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await atomicRenameWithRetry(tmp, dest);
      } finally { await fs.rm(tmp, { force: true }).catch(() => undefined); }
    });
    this.tail = write.catch(() => undefined);
    return write;
  }
}
