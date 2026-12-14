import path from 'node:path';
import { assertToolScope } from './security/request-principal.js';
import type { GoalRepairRule } from './goal-plan-contract.js';
import { isRepairableVerification, isRepairTemplate } from './goal-plan-contract.js';
import type { WorkObjective, WorkTask } from './task-graph.js';
import type { TaskAttemptRecord } from './task-attempt-store.js';
import type { WorkflowRunRecord } from './workflow-run-store.js';
import type { WorktreeState } from './worktree-manager.js';

interface Attempts { getForGeneration(objectiveId: string, taskId: string, generation: number): Promise<TaskAttemptRecord | undefined>; }
interface WorkflowRuns { get(id: string): Promise<WorkflowRunRecord>; }
interface Graphs { insertGoalRepair(objectiveId: string, expectedPlan: string, verificationId: string, templateId: string, attemptId: string): Promise<WorkObjective>; }
interface Worktrees { status(sessionId: string): Promise<WorktreeState>; }
interface Paths { resolveExisting(workspace: string, relativePath?: string): Promise<string>; }

export interface GoalEvidence {
  taskId: string;
  generation: number;
  attemptId: string;
  workflowRunId: string;
  workflow: string;
  startedAt: string;
  endedAt: string;
}

export class GoalRecoveryService {
  constructor(private readonly attempts: Attempts, private readonly workflowRuns: WorkflowRuns,
    private readonly graphs: Graphs, private readonly worktrees: Worktrees, private readonly paths: Paths) {}

  async validate(graph: WorkObjective, rules: GoalRepairRule[], acceptanceIds: string[]): Promise<void> {
    for (const id of new Set([...acceptanceIds, ...rules.map(r => r.verificationTaskId)])) {
      const verify = graph.tasks.find(t => t.id === id);
      if (!verify || !isRepairableVerification(verify)) throw new Error('GOAL_VERIFICATION_NOT_ALLOWED: only isolated software build/test workflows are supported.');
      await this.assertWorktree(graph, verify);
    }
    if (rules.length) assertToolScope('work_objective_mutate');
    for (const rule of rules) {
      const verify = graph.tasks.find(t => t.id === rule.verificationTaskId)!;
      const template = graph.tasks.find(t => t.id === rule.templateTaskId);
      if (!template || !isRepairTemplate(template) || !verify.dependencies.includes(template.id)) {
        throw new Error('GOAL_REPAIR_TEMPLATE_INVALID: use an existing source-edit worker dependency.');
      }
    }
  }

  private async assertWorktree(graph: WorkObjective, task: WorkTask): Promise<void> {
    const binding = task.execution;
    const wt = await this.worktrees.status(graph.workSessionId);
    if (binding?.kind !== 'engineering-workflow' || !wt.worktreePath || binding.workspace !== wt.workspace) throw new Error('GOAL_WORKTREE_REQUIRED');
    const [actual, expected] = await Promise.all([this.paths.resolveExisting(binding.workspace, binding.projectPath), this.paths.resolveExisting(wt.workspace, wt.worktreePath)]);
    if (path.relative(expected, actual) !== '') throw new Error('GOAL_VERIFICATION_OUTSIDE_WORKTREE');
  }

  private async evidence(graph: WorkObjective, task: WorkTask, status: 'failed' | 'succeeded'): Promise<GoalEvidence | undefined> {
    if (!isRepairableVerification(task) || task.status !== status || task.execution?.kind !== 'engineering-workflow') return;
    const attempt = await this.attempts.getForGeneration(graph.id, task.id, task.generation);
    if (attempt?.status !== status || attempt.cancelRequestedAt || !attempt.workflowRunId || !attempt.endedAt) return;
    const run = await this.workflowRuns.get(attempt.workflowRunId);
    if (run.status !== status || !run.endedAt || run.workflow !== task.execution.workflow
      || run.workspace !== task.execution.workspace || run.projectPath !== task.execution.projectPath
      || run.principalId !== graph.principalId || run.workSessionId !== graph.workSessionId) return;
    return { taskId: task.id, generation: task.generation, attemptId: attempt.id, workflowRunId: run.id, workflow: run.workflow, startedAt: run.startedAt, endedAt: run.endedAt };
  }

  async repair(graph: WorkObjective, expectedPlan: string, rules: GoalRepairRule[]): Promise<WorkObjective | undefined> {
    const failed = graph.tasks.filter(t => t.status === 'failed');
    if (failed.length !== 1 || graph.tasks.some(t => t.status === 'running' || t.status === 'cancelled')) return;
    const task = failed[0]!;
    const rule = rules.find(r => r.verificationTaskId === task.id);
    if (!rule) return;
    const template = graph.tasks.find(t => t.id === rule.templateTaskId);
    if (!template || template.status !== 'succeeded' || !isRepairTemplate(template)) return;
    await this.assertWorktree(graph, task);
    const evidence = await this.evidence(graph, task, 'failed');
    if (!evidence) return;
    assertToolScope('work_objective_mutate');
    return this.graphs.insertGoalRepair(graph.id, expectedPlan, task.id, template.id, evidence.attemptId);
  }

  async accept(graph: WorkObjective, ids: string[], repairTaskIds: string[] = []): Promise<GoalEvidence[] | undefined> {
    const result: GoalEvidence[] = [];
    const repairEnds = graph.tasks.filter(t => repairTaskIds.includes(t.id) || t.concurrency.operation === 'source.edit').map(t => t.endedAt ?? '');
    if (repairEnds.includes('')) return;
    const latestRepair = repairEnds.sort().at(-1) ?? '';
    for (const id of ids) {
      const task = graph.tasks.find(t => t.id === id);
      if (!task) return;
      await this.assertWorktree(graph, task);
      const evidence = await this.evidence(graph, task, 'succeeded');
      if (!evidence || evidence.startedAt < latestRepair) return;
      result.push(evidence);
    }
    return result;
  }
}
