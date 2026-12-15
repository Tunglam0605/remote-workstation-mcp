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
