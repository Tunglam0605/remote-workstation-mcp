import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveResourceOwner, type ResourceOwnerSource } from './security/execution-context.js';
import { setupConfigDir } from './setup/settings.js';
import { atomicRenameWithRetry } from './task-attempt-store.js';

export interface NodeInterlockRecord {
  version: 1;
  id: string;
  pid: number;
  principalId: string;
  workSessionId: string;
  kind: 'workflow';
  label: string;
  acquiredAt: string;
}

interface NodeInterlockFileV1 {
  version: 1;
  records: NodeInterlockRecord[];
}

export interface NodeInterlockStoreOptions {
  file?: string;
  now?: () => Date;
  pid?: number;
  pidAlive?: (pid: number) => boolean;
}

function defaultPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
}

export class NodeInterlockStore {
  private mutationTail: Promise<void> = Promise.resolve();
  private readonly file: string;
  private readonly now: () => Date;
  private readonly pid: number;
  private readonly pidAlive: (pid: number) => boolean;

  constructor(
    private readonly ownerSource: ResourceOwnerSource = 'unknown',
    options: NodeInterlockStoreOptions = {}
  ) {
    this.file = options.file ?? path.join(setupConfigDir(), 'runtime', 'work-session-interlocks.json');
    this.now = options.now ?? (() => new Date());
    this.pid = options.pid ?? process.pid;
    this.pidAlive = options.pidAlive ?? defaultPidAlive;
  }

  private async load(): Promise<NodeInterlockFileV1> {
    try {
      const parsed = JSON.parse((await fs.readFile(this.file, 'utf8')).replace(/^\uFEFF/, '')) as Partial<NodeInterlockFileV1>;
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.records)) {
        throw new Error(`Invalid Work Session interlock store at '${this.file}'.`);
      }
      const ids = new Set<string>();
      for (const record of parsed.records) {
        if (!record || record.version !== 1 || typeof record.id !== 'string' || !record.id ||
            ids.has(record.id) || !Number.isSafeInteger(record.pid) || record.pid <= 0 ||
            typeof record.principalId !== 'string' || !record.principalId ||
            typeof record.workSessionId !== 'string' || !record.workSessionId ||
            record.kind !== 'workflow' || typeof record.label !== 'string' || !record.label ||
            typeof record.acquiredAt !== 'string' || !Number.isFinite(Date.parse(record.acquiredAt))) {
          throw new Error(`Invalid Work Session interlock record at '${this.file}'.`);
        }
        ids.add(record.id);
      }
      return { version: 1, records: parsed.records };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, records: [] };
      throw error;
    }
  }

  private async save(state: NodeInterlockFileV1): Promise<void> {
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { flag: 'wx', encoding: 'utf8', mode: 0o600 });
      await atomicRenameWithRetry(temp, this.file);
    } finally {
      await fs.rm(temp, { force: true }).catch(() => undefined);
    }
  }

  private get writerLock(): string { return this.file + '.write-lock'; }

  private async assertNoWriter(): Promise<void> {
    try { await fs.lstat(this.writerLock); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    throw new Error('INTERLOCK_WRITE_BUSY: inspect outstanding journal writer.');
  }

  // Serialize only journal mutations, not the engineering workflows themselves.
  // A crashed writer leaves its directory for explicit owner recovery.
  private async mutate<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.mutationTail;
    let release!: () => void;
    this.mutationTail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const until = Date.now() + 2000;
      for (;;) {
        try { await fs.mkdir(this.writerLock, { mode: 0o700 }); break; }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          if (Date.now() >= until) throw new Error('INTERLOCK_WRITE_BUSY: inspect outstanding journal writer.');
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      }
      const ownerFile = path.join(this.writerLock, 'owner.json');
      try {
        await fs.writeFile(ownerFile, JSON.stringify({pid: process.pid, startedAt: new Date().toISOString()})+'\n',
          {flag: 'wx', mode: 0o600});
        return await operation();
      } finally {
        await fs.rm(ownerFile, { force: true });
        await fs.rmdir(this.writerLock);
      }
    } finally {
      release();
    }
  }

  async reconcileStale(): Promise<number> {
    return this.mutate(async () => {
      const state = await this.load();
      const before = state.records.length;
      state.records = state.records.filter(record => this.pidAlive(record.pid));
      const removed = before - state.records.length;
      if (removed > 0) await this.save(state);
      return removed;
    });
  }

  async acquireWorkflow(label: string): Promise<NodeInterlockRecord> {
    const normalized = label.trim();
    if (!normalized || normalized.length > 256 || normalized.includes('\0')) {
      throw new Error('Node interlock workflow label must be 1..256 characters.');
    }
    const owner = resolveResourceOwner(this.ownerSource);
    return this.mutate(async () => {
      const state = await this.load();
      state.records = state.records.filter(record => this.pidAlive(record.pid));
      const record: NodeInterlockRecord = {
        version: 1,
        id: randomUUID(),
        pid: this.pid,
        principalId: owner.principalId,
        workSessionId: owner.workSessionId,
        kind: 'workflow',
        label: normalized,
        acquiredAt: this.now().toISOString()
      };
      state.records.push(record);
      await this.save(state);
      return structuredClone(record);
    });
  }

  async release(id: string): Promise<void> {
    const owner = resolveResourceOwner(this.ownerSource);
    await this.mutate(async () => {
      const state = await this.load();
      const index = state.records.findIndex(record =>
        record.id === id &&
        record.pid === this.pid &&
        record.principalId === owner.principalId &&
        record.workSessionId === owner.workSessionId
      );
      if (index < 0) throw new Error(`Unknown node interlock '${id}'.`);
      state.records.splice(index, 1);
      await this.save(state);
    });
  }

  async listOwned(): Promise<NodeInterlockRecord[]> {
    const owner = resolveResourceOwner(this.ownerSource);
    const state = await this.load();
    return state.records
      .filter(record =>
        this.pidAlive(record.pid) &&
        record.principalId === owner.principalId &&
        record.workSessionId === owner.workSessionId
      )
      .map(record => structuredClone(record));
  }

  async listActive(): Promise<NodeInterlockRecord[]> {
    await this.assertNoWriter();
    const state = await this.load();
    await this.assertNoWriter();
    return state.records.filter(record => this.pidAlive(record.pid)).map(record => structuredClone(record));
  }
}
