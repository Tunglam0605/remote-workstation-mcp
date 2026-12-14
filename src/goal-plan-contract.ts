import { createHash } from 'node:crypto';
import type { WorkObjective, WorkTask } from './task-graph.js';

export const REPAIRABLE_WORKFLOWS = new Set(['firmware.build', 'platformio.build', 'ros2.build', 'ros2.test']);

export function goalTaskIdentity(t: WorkTask): string {
  return JSON.stringify([t.id, t.generation, t.title, t.description, t.priority, t.dependencies, t.concurrency, t.execution, t.planning]);
}

export function goalPlanIdentity(graph: WorkObjective): string {
  return createHash('sha256').update(JSON.stringify([graph.objective, graph.tasks.map(goalTaskIdentity)])).digest('hex');
}

export function isRepairableVerification(task: WorkTask): boolean {
  return task.execution?.kind === 'engineering-workflow' && REPAIRABLE_WORKFLOWS.has(task.execution.workflow)
    && task.concurrency.operation === 'build.isolated';
}

export function isRepairTemplate(task: WorkTask): boolean {
  return task.execution?.kind === 'worker-provider'
    && ['codex-local', 'antigravity-local'].includes(task.execution.providerId)
    && task.concurrency.operation === 'source.edit' && Boolean(task.concurrency.key);
}

export interface GoalRepairRule {
  verificationTaskId: string;
  templateTaskId: string;
}
