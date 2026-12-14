import { randomUUID } from 'node:crypto';
import { goalPlanIdentity, goalTaskIdentity, isRepairableVerification, isRepairTemplate } from './goal-plan-contract.js';
import fs from 'node:fs/promises';
import { atomicRenameWithRetry } from './task-attempt-store.js';
import path from 'node:path';
import { ConcurrencyPolicy, type ConcurrencyDecision, type ConcurrencyOperation } from './concurrency-policy.js';
import { engineeringWorkflowIdSchema, persistedWorkflowParametersSchema, type PersistedWorkflowParameters } from './engineering-workflow-contract.js';
import { resolveResourceOwner, type ResourceOwnerSource } from './security/execution-context.js';
import { setupConfigDir } from './setup/settings.js';

export type WorkObjectiveStatus = 'active' | 'succeeded' | 'failed' | 'blocked';
export type WorkTaskStatus = 'pending' | 'ready' | 'running' | 'succeeded' | 'failed' | 'blocked' | 'cancelled';

export interface WorkTaskConcurrency {
  operation?: ConcurrencyOperation;
  key?: string;
}

export interface WorkTaskPlanningMetadata {
  source: 'decomposition';
  key: string;
  intent?: string;
  preferredTarget?: string;
}

export interface EngineeringWorkflowTaskExecutionBinding {
  kind: 'engineering-workflow';
  workspace: string;
  projectPath: string;
  workflow: string;
  parameters: PersistedWorkflowParameters;
}

export interface WorkerProviderTaskExecutionBinding {
  kind: 'worker-provider';
  providerId: string;
}

export type WorkTaskExecutionBinding =
  | EngineeringWorkflowTaskExecutionBinding
  | WorkerProviderTaskExecutionBinding;

export interface WorkTask {
  version: 1;
  id: string;
  objectiveId: string;
  sequence: number;
  generation: number;
  title: string;
  description?: string;
  priority: number;
  status: WorkTaskStatus;
  dependencies: string[];
  concurrency: WorkTaskConcurrency;
  planning?: WorkTaskPlanningMetadata;
  execution?: WorkTaskExecutionBinding;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  endedAt?: string;
  error?: string;
}

export interface WorkObjective {
  version: 1;
  id: string;
  principalId: string;
  workSessionId: string;
  name: string;
  objective: string;
  status: WorkObjectiveStatus;
  createdAt: string;
  updatedAt: string;
  tasks: WorkTask[];
}

interface TaskGraphFileV1 {
  version: 1;
  objectives: WorkObjective[];
}

export interface WorkObjectiveCreateInput {
  name: string;
  objective: string;
}

export interface WorkTaskCreateInput {
  title: string;
  description?: string;
  priority?: number;
  dependencies?: string[];
  concurrency?: WorkTaskConcurrency;
  planning?: WorkTaskPlanningMetadata;
  execution?: WorkTaskExecutionBinding;
}

export interface WorkTaskBatchItemInput {
  key: string;
  dependsOn?: string[];
  task: WorkTaskCreateInput;
}

export interface WorkTaskBatchCreateInput {
  tasks: WorkTaskBatchItemInput[];
  requireEmpty?: boolean;
}

export interface WorkTaskBatchCreateResult {
  tasks: WorkTask[];
  keyMap: Record<string, string>;
}

export interface TaskGraphStoreOptions {
  file?: string;
  now?: () => Date;
  maxObjectives?: number;
  maxTasksPerObjective?: number;
}

export interface ScheduledTask {
  task: WorkTask;
  concurrencyDecision?: ConcurrencyDecision;
  dispatchable: boolean;
  blocker?: 'OWNER_LOCAL_ONLY' | 'CONCURRENCY_KEY_REQUIRED' | 'CONCURRENCY_OPERATION_REQUIRED' | 'EXECUTION_BINDING_REQUIRED';
  requiresLeaseCheck: boolean;
}

function bounded(value: string, field: string, max: number): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > max || normalized.includes('\0')) {
    throw new Error(`${field} must be non-empty text of at most ${max} characters.`);
  }
  return normalized;
}

function boundedOptional(value: string | undefined, field: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  if (!normalized) return undefined;
  if (normalized.length > max || normalized.includes('\0')) {
    throw new Error(`${field} must be text of at most ${max} characters.`);
  }
  return normalized;
}

function boundedPriority(value: number | undefined): number {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < -1000 || value > 1000) {
    throw new Error('priority must be an integer between -1000 and 1000.');
  }
  return value;
}

function uniqueDependencies(values: string[] | undefined): string[] {
  if (!values) return [];
  if (values.length > 64) throw new Error('dependencies accepts at most 64 task ids.');
  const normalized = values.map((value, index) => bounded(value, `dependencies[${index}]`, 64));
  if (new Set(normalized).size !== normalized.length) {
    throw new Error('dependencies must not contain duplicate task ids.');
  }
  return normalized;
}

function normalizePlanning(value: WorkTaskPlanningMetadata | undefined): WorkTaskPlanningMetadata | undefined {
  if (!value) return undefined;
  const key = bounded(value.key, 'planning.key', 64);
  if (!/^[a-z][a-z0-9._-]{0,63}$/.test(key)) {
    throw new Error('planning.key must match [a-z][a-z0-9._-]{0,63}.');
  }
  const intent = boundedOptional(value.intent, 'planning.intent', 32);
  const preferredTarget = boundedOptional(value.preferredTarget, 'planning.preferredTarget', 64);
  return {
    source: 'decomposition',
    key,
    ...(intent ? { intent } : {}),
    ...(preferredTarget ? { preferredTarget } : {})
  };
}

function normalizeBatchKey(value: string, field: string): string {
  const key = bounded(value, field, 64);
  if (!/^[a-z][a-z0-9._-]{0,63}$/.test(key)) {
    throw new Error(`${field} must match [a-z][a-z0-9._-]{0,63}.`);
  }
  return key;
}

function normalizeExecution(
  value: WorkTaskExecutionBinding | undefined
): WorkTaskExecutionBinding | undefined {
  if (!value) return undefined;
  if (value.kind === 'engineering-workflow') {
    return {
      kind: 'engineering-workflow',
      workspace: bounded(value.workspace, 'execution.workspace', 128),
      projectPath: bounded(value.projectPath || '.', 'execution.projectPath', 1024),
      workflow: engineeringWorkflowIdSchema.parse(value.workflow),
      parameters: persistedWorkflowParametersSchema.parse(value.parameters ?? {})
    };
  }
  if (value.kind === 'worker-provider') {
    const providerId = bounded(value.providerId, 'execution.providerId', 64);
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(providerId)) {
      throw new Error('execution.providerId must match [a-z0-9][a-z0-9._-]{0,63}.');
    }
    return { kind: 'worker-provider', providerId };
  }
  throw new Error('Unsupported Work Task execution binding.');
}

function validateTask(value: unknown): WorkTask {
  if (!value || typeof value !== 'object') throw new Error('Invalid Work Task record.');
  const task = value as Partial<WorkTask>;
  if (
    task.version !== 1 ||
    typeof task.id !== 'string' ||
    typeof task.objectiveId !== 'string' ||
    !Number.isSafeInteger(task.sequence) ||
    (task.generation !== undefined && (!Number.isSafeInteger(task.generation) || task.generation < 1)) ||
    typeof task.title !== 'string' ||
    !Number.isSafeInteger(task.priority) ||
    !['pending', 'ready', 'running', 'succeeded', 'failed', 'blocked', 'cancelled'].includes(task.status ?? '') ||
    !Array.isArray(task.dependencies) ||
    !task.dependencies.every(item => typeof item === 'string') ||
    !task.concurrency ||
    typeof task.concurrency !== 'object' ||
    typeof task.createdAt !== 'string' ||
    typeof task.updatedAt !== 'string'
  ) {
    throw new Error('Invalid Work Task record.');
  }
  return {
    ...(task as WorkTask),
    generation: task.generation ?? 1,
    ...(task.planning !== undefined
      ? { planning: normalizePlanning(task.planning as WorkTaskPlanningMetadata) }
      : {}),
    ...(task.execution !== undefined
      ? { execution: normalizeExecution(task.execution as WorkTaskExecutionBinding) }
      : {})
  };
}

function validateObjective(value: unknown): WorkObjective {
  if (!value || typeof value !== 'object') throw new Error('Invalid Work Objective record.');
  const objective = value as Partial<WorkObjective>;
  if (
    objective.version !== 1 ||
    typeof objective.id !== 'string' ||
    typeof objective.principalId !== 'string' ||
    typeof objective.workSessionId !== 'string' ||
    typeof objective.name !== 'string' ||
    typeof objective.objective !== 'string' ||
    !['active', 'succeeded', 'failed', 'blocked'].includes(objective.status ?? '') ||
    typeof objective.createdAt !== 'string' ||
    typeof objective.updatedAt !== 'string' ||
    !Array.isArray(objective.tasks)
  ) {
    throw new Error('Invalid Work Objective record.');
  }
  const tasks = objective.tasks.map(validateTask);
  if (tasks.some(task => task.objectiveId !== objective.id)) {
    throw new Error('Work Task objectiveId does not match its containing Work Objective.');
  }
  return { ...(objective as WorkObjective), tasks };
}

function assertAcyclic(tasks: WorkTask[]): void {
  const byId = new Map(tasks.map(task => [task.id, task]));
  for (const task of tasks) {
    for (const dependency of task.dependencies) {
      if (!byId.has(dependency)) {
        throw new Error(`Task '${task.id}' depends on unknown task '${dependency}'.`);
      }
      if (dependency === task.id) throw new Error(`Task '${task.id}' cannot depend on itself.`);
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (taskId: string): void => {
    if (visited.has(taskId)) return;
    if (visiting.has(taskId)) throw new Error(`Task dependency cycle detected at '${taskId}'.`);
    visiting.add(taskId);
    for (const dependency of byId.get(taskId)?.dependencies ?? []) visit(dependency);
    visiting.delete(taskId);
    visited.add(taskId);
  };
  for (const task of tasks) visit(task.id);
}

function normalizeGraph(objective: WorkObjective, timestamp: string): void {
  assertAcyclic(objective.tasks);
  const byId = new Map(objective.tasks.map(task => [task.id, task]));

  let changed = true;
  while (changed) {
    changed = false;
    for (const task of objective.tasks) {
      if (['running', 'succeeded', 'failed', 'cancelled'].includes(task.status)) continue;
      const deps = task.dependencies.map(id => byId.get(id)!);
      const shouldBlock = deps.some(dep => dep.status === 'failed' || dep.status === 'blocked' || dep.status === 'cancelled');
      const shouldReady = !shouldBlock && deps.every(dep => dep.status === 'succeeded');
      const nextStatus: WorkTaskStatus = shouldBlock ? 'blocked' : shouldReady ? 'ready' : 'pending';
      if (task.status !== nextStatus) {
        task.status = nextStatus;
        task.updatedAt = timestamp;
        if (nextStatus !== 'blocked') delete task.error;
        changed = true;
      }
      if (nextStatus === 'blocked' && !task.error) {
        task.error = 'blocked-by-dependency';
      }
    }
  }

  if (objective.tasks.length === 0) {
    objective.status = 'active';
  } else if (objective.tasks.every(task => task.status === 'succeeded')) {
    objective.status = 'succeeded';
  } else if (objective.tasks.some(task => task.status === 'failed')) {
    objective.status = 'failed';
  } else if (
    objective.tasks.every(task => ['succeeded', 'blocked', 'cancelled'].includes(task.status)) &&
    objective.tasks.some(task => task.status === 'blocked' || task.status === 'cancelled')
  ) {
    objective.status = 'blocked';
  } else {
    objective.status = 'active';
  }
  objective.updatedAt = timestamp;
}

export class TaskGraphStore {
  private mutationTail: Promise<void> = Promise.resolve();
  private readonly file: string;
  private readonly now: () => Date;
  private readonly maxObjectives: number;
  private readonly maxTasksPerObjective: number;

  constructor(
    private readonly ownerSource: ResourceOwnerSource = 'unknown',
    options: TaskGraphStoreOptions = {}
  ) {
    this.file = options.file ?? path.join(setupConfigDir(), 'work-objectives.json');
    this.now = options.now ?? (() => new Date());
    this.maxObjectives = Math.max(10, Math.min(options.maxObjectives ?? 500, 5000));
    this.maxTasksPerObjective = Math.max(10, Math.min(options.maxTasksPerObjective ?? 500, 5000));
  }

  private owner() {
    const owner = resolveResourceOwner(this.ownerSource);
    if (owner.implicit) {
      throw new Error('Work Objective operations require an explicit Work Session.');
    }
    return owner;
  }

  private async load(): Promise<TaskGraphFileV1> {
    try {
      const parsed = JSON.parse((await fs.readFile(this.file, 'utf8')).replace(/^\uFEFF/, '')) as Partial<TaskGraphFileV1>;
      if (parsed.version !== 1 || !Array.isArray(parsed.objectives)) {
        throw new Error(`Invalid Task Graph store at '${this.file}'.`);
      }
      return { version: 1, objectives: parsed.objectives.map(validateObjective) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, objectives: [] };
      throw error;
    }
  }

  private async save(state: TaskGraphFileV1): Promise<void> {
    if (state.objectives.length > this.maxObjectives) {
      const removable = state.objectives.filter(item => item.status !== 'active');
      const keepIds = new Set(
        [...state.objectives]
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, this.maxObjectives)
          .map(item => item.id)
      );
      if (removable.length > 0) state.objectives = state.objectives.filter(item => keepIds.has(item.id));
    }
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try { await atomicRenameWithRetry(temp, this.file); } finally { await fs.rm(temp, { force: true }).catch(() => undefined); }
    if (process.platform !== 'win32') await fs.chmod(this.file, 0o600);
  }

  private async mutate<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.mutationTail;
    let release!: () => void;
    this.mutationTail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private ownedObjective(state: TaskGraphFileV1, objectiveId: string): WorkObjective {
    const owner = this.owner();
    const normalized = bounded(objectiveId, 'objectiveId', 64);
    const objective = state.objectives.find(item =>
      item.id === normalized &&
      item.principalId === owner.principalId &&
      item.workSessionId === owner.workSessionId
    );
    if (!objective) throw new Error(`Unknown Work Objective '${normalized}'.`);
    return objective;
  }

  async create(input: WorkObjectiveCreateInput): Promise<WorkObjective> {
    const owner = this.owner();
    const name = bounded(input.name, 'name', 128);
    const objectiveText = bounded(input.objective, 'objective', 2048);
    return this.mutate(async () => {
      const state = await this.load();
      const timestamp = this.now().toISOString();
      const objective: WorkObjective = {
        version: 1,
        id: randomUUID(),
        principalId: owner.principalId,
        workSessionId: owner.workSessionId,
        name,
        objective: objectiveText,
        status: 'active',
        createdAt: timestamp,
        updatedAt: timestamp,
        tasks: []
      };
      state.objectives.push(objective);
      await this.save(state);
      return structuredClone(objective);
    });
  }

  async addTask(objectiveId: string, input: WorkTaskCreateInput): Promise<WorkTask> {
    return this.mutate(async () => {
      const state = await this.load();
      const objective = this.ownedObjective(state, objectiveId);
      if (objective.tasks.length >= this.maxTasksPerObjective) {
        throw new Error(`Work Objective accepts at most ${this.maxTasksPerObjective} tasks.`);
      }
      const timestamp = this.now().toISOString();
      const execution = normalizeExecution(input.execution);
      const planning = normalizePlanning(input.planning);
      const task: WorkTask = {
        version: 1,
        id: randomUUID(),
        objectiveId: objective.id,
        sequence: objective.tasks.length + 1,
        generation: 1,
        title: bounded(input.title, 'title', 256),
        ...(boundedOptional(input.description, 'description', 2048) ? { description: boundedOptional(input.description, 'description', 2048) } : {}),
        priority: boundedPriority(input.priority),
        status: 'pending',
        dependencies: uniqueDependencies(input.dependencies),
        concurrency: {
          ...(input.concurrency?.operation ? { operation: input.concurrency.operation } : {}),
          ...(boundedOptional(input.concurrency?.key, 'concurrency.key', 512) ? { key: boundedOptional(input.concurrency?.key, 'concurrency.key', 512) } : {})
        },
        ...(planning ? { planning } : {}),
        ...(execution ? { execution } : {}),
        createdAt: timestamp,
        updatedAt: timestamp
      };
      objective.tasks.push(task);
      normalizeGraph(objective, timestamp);
      await this.save(state);
      return structuredClone(task);
    });
  }

  async addTaskBatch(objectiveId: string, input: WorkTaskBatchCreateInput): Promise<WorkTaskBatchCreateResult> {
    return this.mutate(async () => {
      if (!Array.isArray(input.tasks) || input.tasks.length < 1 || input.tasks.length > 64) {
        throw new Error('Task batch must contain between 1 and 64 tasks.');
      }
      const state = await this.load();
      const objective = this.ownedObjective(state, objectiveId);
      if ((input.requireEmpty ?? true) && objective.tasks.length > 0) {
        throw new Error('OBJECTIVE_ALREADY_DECOMPOSED: atomic decomposition requires an objective with no existing tasks.');
      }
      if (objective.tasks.length + input.tasks.length > this.maxTasksPerObjective) {
        throw new Error(`Work Objective accepts at most ${this.maxTasksPerObjective} tasks.`);
      }

      const keys = input.tasks.map((item, index) => normalizeBatchKey(item.key, `tasks[${index}].key`));
      if (new Set(keys).size !== keys.length) throw new Error('Task batch keys must be unique.');
      const keySet = new Set(keys);
      input.tasks.forEach((item, index) => {
        const dependencies = item.dependsOn ?? [];
        if (dependencies.length > 64) throw new Error(`tasks[${index}].dependsOn accepts at most 64 task keys.`);
        const normalized = dependencies.map((value, depIndex) => normalizeBatchKey(value, `tasks[${index}].dependsOn[${depIndex}]`));
        if (new Set(normalized).size !== normalized.length) throw new Error(`tasks[${index}].dependsOn must not contain duplicate task keys.`);
        for (const dependency of normalized) {
          if (!keySet.has(dependency)) throw new Error(`Task '${keys[index]}' depends on unknown task key '${dependency}'.`);
          if (dependency === keys[index]) throw new Error(`Task '${keys[index]}' cannot depend on itself.`);
        }
      });

      const idByKey = new Map(keys.map(key => [key, randomUUID()]));
      const timestamp = this.now().toISOString();
      const created: WorkTask[] = input.tasks.map((item, index) => {
        const taskInput = item.task;
        const execution = normalizeExecution(taskInput.execution);
        const planning = normalizePlanning(taskInput.planning ?? { source: 'decomposition', key: keys[index] });
        const dependencies = (item.dependsOn ?? []).map(key => idByKey.get(normalizeBatchKey(key, 'dependsOn'))!);
        return {
          version: 1,
          id: idByKey.get(keys[index])!,
          objectiveId: objective.id,
          sequence: objective.tasks.length + index + 1,
          generation: 1,
          title: bounded(taskInput.title, `tasks[${index}].title`, 256),
          ...(boundedOptional(taskInput.description, `tasks[${index}].description`, 2048)
            ? { description: boundedOptional(taskInput.description, `tasks[${index}].description`, 2048) }
            : {}),
          priority: boundedPriority(taskInput.priority),
          status: 'pending' as const,
          dependencies,
          concurrency: {
            ...(taskInput.concurrency?.operation ? { operation: taskInput.concurrency.operation } : {}),
            ...(boundedOptional(taskInput.concurrency?.key, `tasks[${index}].concurrency.key`, 512)
              ? { key: boundedOptional(taskInput.concurrency?.key, `tasks[${index}].concurrency.key`, 512) }
              : {})
          },
          ...(planning ? { planning } : {}),
          ...(execution ? { execution } : {}),
          createdAt: timestamp,
          updatedAt: timestamp
        };
      });

      objective.tasks.push(...created);
      assertAcyclic(objective.tasks);
      normalizeGraph(objective, timestamp);
      await this.save(state);
      return {
        tasks: created.map(task => structuredClone(objective.tasks.find(item => item.id === task.id)!)),
        keyMap: Object.fromEntries(keys.map(key => [key, idByKey.get(key)!]))
      };
    });
  }

  async replaceDependencies(objectiveId: string, taskId: string, dependencies: string[]): Promise<WorkTask> {
    return this.mutate(async () => {
      const state = await this.load();
      const objective = this.ownedObjective(state, objectiveId);
      const task = objective.tasks.find(item => item.id === bounded(taskId, 'taskId', 64));
      if (!task) throw new Error(`Unknown Work Task '${taskId}'.`);
      if (['running', 'succeeded', 'failed', 'cancelled'].includes(task.status)) {
        throw new Error(`Cannot change dependencies while task '${task.id}' is ${task.status}.`);
      }
      const previous = task.dependencies;
      task.dependencies = uniqueDependencies(dependencies);
      try {
        assertAcyclic(objective.tasks);
      } catch (error) {
        task.dependencies = previous;
        throw error;
      }
      const timestamp = this.now().toISOString();
      normalizeGraph(objective, timestamp);
      await this.save(state);
      return structuredClone(task);
    });
  }

  // Atomic repair insertion: failed verification remains the same task identity, with a fresh generation.
  async insertGoalRepair(objectiveId: string, expectedPlan: string, verificationId: string, templateId: string, attemptId: string): Promise<WorkObjective> {
    return this.mutate(async () => {
      const state = await this.load();
      const objective = this.ownedObjective(state, objectiveId);
      if (goalPlanIdentity(objective) !== expectedPlan) throw new Error('GOAL_PLAN_CHANGED');
      const verify = objective.tasks.find(t => t.id === verificationId);
      const template = objective.tasks.find(t => t.id === templateId);
      if (!verify || !template || verify.status !== 'failed' || !isRepairableVerification(verify)
        || template.status !== 'succeeded' || !isRepairTemplate(template)
        || !verify.dependencies.includes(template.id)
        || objective.tasks.some(t => t.status === 'running' || t.status === 'cancelled' || (t.status === 'failed' && t.id !== verify.id))) {
        throw new Error('GOAL_REPAIR_NOT_ALLOWED: verification/template state or dependency is invalid.');
      }
      if (objective.tasks.length >= this.maxTasksPerObjective || verify.generation >= 1_000_000) {
        throw new Error('GOAL_REPAIR_CAPACITY');
      }
      const now = this.now().toISOString();
      const description = [
        'Diagnose and fix the failed software verification in the assigned isolated worktree. Stay within the original implementation scope below. Do not deploy, flash, push, or change permissions. Inspect current changes and local build/test diagnostics; repair and retest.',
        'Verification: ' + (verify.execution?.kind === 'engineering-workflow' ? verify.execution.workflow : ''),
        'Failed attempt ID: ' + bounded(attemptId, 'attemptId', 64),
        'Original task: ' + template.title,
        'Original task detail: ' + (template.description ?? '')
      ].join('\n');
      // Fail closed rather than truncating original requirements.
      const repair: WorkTask = {
        version: 1, id: randomUUID(), objectiveId, sequence: objective.tasks.length + 1, generation: 1,
        title: 'Repair verification generation ' + verify.generation,
        description: bounded(description, 'repair description', 2048),
        priority: verify.priority, status: 'pending', dependencies: [...verify.dependencies],
        concurrency: structuredClone(template.concurrency), execution: structuredClone(template.execution),
        createdAt: now, updatedAt: now
      };
      objective.tasks.push(repair);
      verify.dependencies = uniqueDependencies([...verify.dependencies, repair.id]);
      verify.generation++;
      verify.status = 'pending';
      verify.updatedAt = now;
      delete verify.error; delete verify.startedAt; delete verify.endedAt;
      normalizeGraph(objective, now);
      await this.save(state);
      return structuredClone(objective);
    });
  }


  async startTask(objectiveId: string, taskId: string, guard?: { planHash?: string; taskIdentity?: string }): Promise<WorkTask> {
    return this.mutate(async () => {
      const state = await this.load();
      const objective = this.ownedObjective(state, objectiveId);
      const task = objective.tasks.find(item => item.id === bounded(taskId, 'taskId', 64));
      if (!task) throw new Error(`Unknown Work Task '${taskId}'.`);
      if (task.status !== 'ready') throw new Error(`Work Task '${task.id}' is not ready (status=${task.status}).`);
      if (guard?.planHash && goalPlanIdentity(objective) !== guard.planHash) throw new Error('GOAL_PLAN_CHANGED_AT_DISPATCH');
      if (guard?.taskIdentity && goalTaskIdentity(task) !== guard.taskIdentity) throw new Error('TASK_BINDING_CHANGED_AT_DISPATCH');
      const timestamp = this.now().toISOString();
      task.status = 'running';
      task.startedAt = timestamp;
      task.updatedAt = timestamp;
      delete task.endedAt;
      delete task.error;
      normalizeGraph(objective, timestamp);
      await this.save(state);
      return structuredClone(task);
    });
  }

  async finishTask(
    objectiveId: string,
    taskId: string,
    status: 'succeeded' | 'failed' | 'cancelled',
    error?: string
  ): Promise<WorkTask> {
    return this.mutate(async () => {
      const state = await this.load();
      const objective = this.ownedObjective(state, objectiveId);
      const task = objective.tasks.find(item => item.id === bounded(taskId, 'taskId', 64));
      if (!task) throw new Error(`Unknown Work Task '${taskId}'.`);
      if (task.status !== 'running') throw new Error(`Work Task '${task.id}' is not running (status=${task.status}).`);
      const timestamp = this.now().toISOString();
      task.status = status;
      task.updatedAt = timestamp;
      task.endedAt = timestamp;
      const normalizedError = boundedOptional(error, 'error', 1024);
      if (status === 'failed') task.error = normalizedError ?? 'task-failed';
      else if (status === 'cancelled') task.error = normalizedError ?? 'cancelled-by-request';
      else delete task.error;
      normalizeGraph(objective, timestamp);
      await this.save(state);
      return structuredClone(task);
    });
  }

  async cancelTask(
    objectiveId: string,
    taskId: string,
    reason = 'cancelled-by-request'
  ): Promise<WorkTask> {
    return this.mutate(async () => {
      const state = await this.load();
      const objective = this.ownedObjective(state, objectiveId);
      const task = objective.tasks.find(item => item.id === bounded(taskId, 'taskId', 64));
      if (!task) throw new Error(`Unknown Work Task '${taskId}'.`);
      if (task.status === 'running') {
        throw new Error(`TASK_RUNNING: Work Task '${task.id}' is already running and cannot be synchronously preempted by the generic task graph.`);
      }
      if (['succeeded', 'failed', 'cancelled'].includes(task.status)) {
        return structuredClone(task);
      }
      if (task.status === 'blocked') {
        throw new Error(`TASK_BLOCKED: Work Task '${task.id}' is blocked by dependency state.`);
      }
      const timestamp = this.now().toISOString();
      task.status = 'cancelled';
      task.updatedAt = timestamp;
      task.endedAt = timestamp;
      task.error = bounded(reason, 'reason', 1024);
      normalizeGraph(objective, timestamp);
      await this.save(state);
      return structuredClone(task);
    });
  }

  async retryTask(objectiveId: string, taskId: string): Promise<WorkTask> {
    return this.mutate(async () => {
      const state = await this.load();
      const objective = this.ownedObjective(state, objectiveId);
      const task = objective.tasks.find(item => item.id === bounded(taskId, 'taskId', 64));
      if (!task) throw new Error(`Unknown Work Task '${taskId}'.`);
      if (!['failed', 'cancelled'].includes(task.status)) {
        throw new Error(`TASK_NOT_RETRYABLE: Work Task '${task.id}' is ${task.status}; only failed or cancelled tasks may start a new generation.`);
      }
      if (!Number.isSafeInteger(task.generation) || task.generation < 1 || task.generation >= 1_000_000) {
        throw new Error(`TASK_GENERATION_INVALID: Work Task '${task.id}' cannot advance generation.`);
      }
      const timestamp = this.now().toISOString();
      task.generation += 1;
      task.status = 'pending';
      task.updatedAt = timestamp;
      delete task.startedAt;
      delete task.endedAt;
      delete task.error;
      normalizeGraph(objective, timestamp);
      await this.save(state);
      return structuredClone(task);
    });
  }

  async reconcileInterrupted(reason = 'runtime-restarted-before-task-completion'): Promise<WorkTask[]> {
    return this.mutate(async () => {
      const state = await this.load();
      const timestamp = this.now().toISOString();
      const reconciled: WorkTask[] = [];
      for (const objective of state.objectives) {
        for (const task of objective.tasks) {
          if (task.status !== 'running') continue;
          task.status = 'failed';
          task.updatedAt = timestamp;
          task.endedAt = timestamp;
          task.error = bounded(reason, 'reason', 1024);
          reconciled.push(structuredClone(task));
        }
        normalizeGraph(objective, timestamp);
      }
      if (reconciled.length > 0) await this.save(state);
      return reconciled;
    });
  }

  async get(objectiveId: string): Promise<WorkObjective> {
    return this.mutate(async () => {
      const state = await this.load();
      return structuredClone(this.ownedObjective(state, objectiveId));
    });
  }

  async list(): Promise<WorkObjective[]> {
    return this.mutate(async () => {
      const owner = this.owner();
      const state = await this.load();
      return state.objectives
        .filter(item => item.principalId === owner.principalId && item.workSessionId === owner.workSessionId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
        .map(item => structuredClone(item));
    });
  }

  async readyTasks(objectiveId: string): Promise<WorkTask[]> {
    const objective = await this.get(objectiveId);
    return objective.tasks
      .filter(task => task.status === 'ready')
      .sort((a, b) => b.priority - a.priority || a.sequence - b.sequence || a.id.localeCompare(b.id));
  }
}

export class DeterministicTaskScheduler {
  constructor(
    private readonly store: TaskGraphStore,
    private readonly concurrencyPolicy = new ConcurrencyPolicy()
  ) {}

  async plan(objectiveId: string, limit = 32): Promise<ScheduledTask[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128) {
      throw new Error('limit must be an integer between 1 and 128.');
    }
    const ready = (await this.store.readyTasks(objectiveId)).slice(0, limit);
    return ready.map(task => {
      if (!task.concurrency.operation) {
        return {
          task,
          dispatchable: false,
          blocker: 'CONCURRENCY_OPERATION_REQUIRED' as const,
          requiresLeaseCheck: false
        };
      }
      if (!task.execution) {
        return {
          task,
          dispatchable: false,
          blocker: 'EXECUTION_BINDING_REQUIRED' as const,
          requiresLeaseCheck: false
        };
      }
      const decision = this.concurrencyPolicy.classify(task.concurrency.operation);
      if (decision.class === 'owner-local-only') {
        return {
          task,
          concurrencyDecision: decision,
          dispatchable: false,
          blocker: 'OWNER_LOCAL_ONLY' as const,
          requiresLeaseCheck: false
        };
      }
      if (decision.keyRequired && !task.concurrency.key) {
        return {
          task,
          concurrencyDecision: decision,
          dispatchable: false,
          blocker: 'CONCURRENCY_KEY_REQUIRED' as const,
          requiresLeaseCheck: false
        };
      }
      return {
        task,
        concurrencyDecision: decision,
        dispatchable: true,
        requiresLeaseCheck: decision.class !== 'shared'
      };
    });
  }
}
