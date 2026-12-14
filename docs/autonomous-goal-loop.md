# Autonomous Goal Loop (experimental)

## Contract

ChatGPT owns prompt interpretation, scope, acceptance criteria and decomposition. The workstation owns execution of the approved DAG. A detached goal loop repeatedly invokes the existing scheduler and wave execution service; it does not register another planner, expand authorization or infer success from prose.

1. Verify node identity and authorized workspace. Create/resume an explicit Work Session.
2. Create a Work Objective containing the original objective and acceptance criteria.
3. Decompose into executable tasks, including deterministic verification where available. For AI implementation tasks, instruct the worker to inspect, edit, build/test, repair and retest within its assigned worktree and provider timeout. State exact stop conditions.
4. Start work_goal_start with the session/objective IDs, maxWaves, maxMinutes and maxParallel. Defaults: 32 waves, 60 minutes, one task at a time.
5. Read work_goal_status and work_objective_summary / attempts / timeline. Report evidence and blockers, not invented percent completion.
6. Pause with work_goal_pause. To resume after the active wave finishes, explicitly call work_goal_start on the same approved objective. A failed task may be retried only through the existing explicit retry contract, after reviewing evidence.

## Safety and limits

- The loop never adds tasks or expands scope. New task IDs or generations are not selected; a changed plan stops the loop at the next boundary.
- The same owner and session are required for start/status/pause. Existing scheduler, provider policy, leases, interlocks and task attempts remain authoritative.
- Pause and elapsed-time budget apply at wave boundaries, not as hard preemption of a running worker. Provider timeout and task cancellation remain separate controls.
- No automatic reruns of failed hardware, flash, OTA, publishing, or other stateful operations. A failed/cancelled attempt stops the loop.
- The DAG and attempts persist. Loop controls are runtime-local: a runtime restart stops autonomous orchestration; inspect reconciled attempts and explicitly resume. No silent restart/replay.
- Completed means all approved DAG tasks succeeded. Semantic completion requires explicit verification tasks; a worker's self-reported completion is not proof of hardware acceptance.
- The ordinary ChatGPT conversation cannot wake itself up after a turn. This feature continues already-authorized work on the workstation backend. Adaptive model-driven replanning after failed waves is not implemented in this release.

## Example user prompt

/goal start
Project: <authorized workspace/repository>
Objective: Implement the approved feature and verify behavior.
Constraints: preserve production logic and API; use the project coding skill; work in an isolated branch.
Acceptance: build passes, named regression tests pass, diff and evidence available.
Budget: 32 waves, 60 minutes. Do not flash, deploy, push or alter hardware without separate authorization.
Stop on a blocker, permission boundary or exhausted budget.

The slash-style syntax is a natural-language convention interpreted by the connected assistant, not a native ChatGPT command. No new API credentials or provider registration are required by this loop; workers must already be configured and authorized.
