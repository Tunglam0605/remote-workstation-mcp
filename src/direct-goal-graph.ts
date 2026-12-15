// Bounded, deterministic dependency graph for the approved verification plan.
export type CriterionNode = { id: string; dependsOn?: readonly string[] };
export type CriterionEvidence = { criterionId: string; snapshot: string; actionId: string };

export function graphError(nodes: readonly CriterionNode[]): string | undefined {
  const ids = new Set(nodes.map(n => n.id));
  if (ids.size !== nodes.length) return 'Duplicate criterion ID.';
  const byId = new Map(nodes.map(n => [n.id, n]));
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (id: string): string | undefined => {
    if (visiting.has(id)) return 'Criterion dependency cycle: ' + id;
    if (visited.has(id)) return;
    visiting.add(id);
    const deps = byId.get(id)?.dependsOn ?? [];
    if (new Set(deps).size !== deps.length) return 'Duplicate dependency: ' + id;
    for (const dep of deps) {
      if (!ids.has(dep)) return 'Unknown criterion dependency: ' + dep;
      const error = visit(dep);
      if (error) return error;
    }
    visiting.delete(id); visited.add(id);
  };
  for (const node of nodes) {
    const error = visit(node.id);
    if (error) return error;
  }
}

export function dependentClosure(nodes: readonly CriterionNode[], id: string): Set<string> {
  const invalid = new Set([id]);
  for (let changed = true; changed;) {
    changed = false;
    for (const n of nodes) if (!invalid.has(n.id) && n.dependsOn?.some(d => invalid.has(d))) {
      invalid.add(n.id); changed = true;
    }
  }
  return invalid;
}

export function dependenciesSatisfied(node: CriterionNode, evidence: readonly CriterionEvidence[], snapshot?: string): boolean {
  return (node.dependsOn ?? []).every(dep => evidence.some(e => e.criterionId === dep && (snapshot === undefined || e.snapshot === snapshot)));
}

export function validEvidenceOrder(nodes: readonly CriterionNode[], evidence: readonly CriterionEvidence[], actionIds: readonly string[]): boolean {
  return evidence.every(e => {
    const n = nodes.find(n => n.id === e.criterionId);
    const at = actionIds.indexOf(e.actionId);
    return Boolean(n && at >= 0 && (n.dependsOn ?? []).every(dep =>
      evidence.some(d => d.criterionId === dep && d.snapshot === e.snapshot &&
        actionIds.indexOf(d.actionId) >= 0 && actionIds.indexOf(d.actionId) < at)));
  });
}

export type PlanRevision = {
  order?: string[];
  addDependencies?: { criterionId: string; dependsOn: string }[];
};

// Existing criteria remain mandatory; only priority and additional prerequisites may change.
export function reviseCriterionGraph<T extends CriterionNode>(nodes: readonly T[], plan: PlanRevision) {
  const reject = (reason: string): never => { throw new Error('DIRECT_GOAL_PLAN_INVALID: '+reason); };
  if (!plan || typeof plan !== 'object' || Array.isArray(plan) ||
      Object.keys(plan).some(k => k !== 'order' && k !== 'addDependencies')) reject('Unsupported revision field.');
  const ids = new Set(nodes.map(n => n.id));
  const order = plan.order ?? nodes.map(n => n.id);
  const edges = plan.addDependencies ?? [];
  if (!Array.isArray(order) || order.length !== nodes.length || new Set(order).size !== ids.size ||
      order.some(id => !ids.has(id))) reject('Order must contain each existing criterion exactly once.');
  if (!Array.isArray(edges) || edges.length > 8) reject('At most eight new dependencies per revision.');
  const criteria: T[] = order.map(id => ({...nodes.find(n => n.id === id)!}));
  const changed = new Set<string>();
  for (const edge of edges) {
    if (!edge || typeof edge !== 'object' || Object.keys(edge).some(k => k !== 'criterionId' && k !== 'dependsOn') ||
        !ids.has(edge.criterionId) || !ids.has(edge.dependsOn)) reject('Unknown dependency endpoint.');
    const index = criteria.findIndex(n => n.id === edge.criterionId);
    const node = criteria[index]!;
    if ((node.dependsOn ?? []).includes(edge.dependsOn)) reject('Dependency already exists.');
    if ((node.dependsOn?.length ?? 0) >= 15) reject('Dependency limit exceeded.');
    criteria[index] = {...node, dependsOn: [...(node.dependsOn ?? []), edge.dependsOn]};
    changed.add(node.id);
  }
  const error = graphError(criteria);
  if (error) reject(error);
  if (!changed.size && order.every((id,i) => id === nodes[i]?.id)) reject('No plan change.');
  const invalidated = new Set<string>();
  for (const id of changed) for (const dep of dependentClosure(criteria,id)) invalidated.add(dep);
  return {criteria, invalidated};
}
