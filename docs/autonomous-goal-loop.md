# Autonomous Goal Loop (experimental V2)

## Contract

ChatGPT interprets the user prompt, project scope, constraints and acceptance criteria. The workstation runs the approved DAG independently of the initiating request. The loop is bounded, owner/session scoped and uses existing scheduler, worktree, leases, interlocks, provider policy and durable Task Attempts. The assistant does not continue reasoning inside an inactive ordinary chat.

### Launch sequence

1. Verify node identity and workspace; create/resume an explicit Work Session and prepare its isolated Git worktree.
2. Create an Objective containing the original goal and acceptance criteria.
3. Decompose into implementation and verification tasks. For repairable verification, use an existing AI source-edit task as a direct dependency; bind the verification to the exact session worktree, not the original repository.
4. Call work_goal_start with the session/objective IDs, maxWaves (32 default), maxMinutes (60 default), maxParallel (1 default). Optional maxRepairs (0 default, 0–8), repairRules (verificationTaskId/templateTaskId pairs), acceptanceTaskIds (explicit isolated software verification tasks).
5. Observe work_goal_status and work_objective_summary/attempts/timeline. Use work_goal_pause to pause after the current wave; explicit work_goal_start resumes with a new budget. Review checkpoint and attempts before restart.

### Bounded adaptive correction

With opt-in repair rules, a single failed verification from the allowlist (firmware.build, platformio.build, ros2.build, ros2.test) may trigger an atomic graph update. The failed generation must have a matching durable failed Task Attempt and Workflow Run. The repair is a new source-edit task using an existing succeeded Codex/Antigravity template's scope and execution binding, with instructions to diagnose and correct the software failure. The same verification task is advanced to a fresh generation and depends on the repair. The old attempt remains immutable. No arbitrary AI-produced graph mutations, provider registration, permissions, new goals or hardware replay are permitted.

Blocked, cancelled, missing evidence, non-isolated paths, failed repair workers, multiple simultaneous failures, modified plans and exhausted repair or wave budgets stop rather than blindly retry. A build/test failure may still be non-code-related (e.g. unavailable toolchain); the repair worker must stop on an environmental or authority blocker. The elapsed-time limit and pause take effect between waves, not by hard-preempting a running worker.

### Evidence and checkpoints

Configured acceptance IDs and repair-rule verification IDs require matching successful current-generation Task Attempt and Workflow Run records. Verification must start after all source-edit/repair tasks finish; stale evidence blocks completion. Evidence is scoped to selected software workflows, not proof of full behavioral equivalence or hardware acceptance. Without acceptance IDs, completion means DAG success only.

A latest checkpoint per principal/session/objective is stored in the local goal-checkpoints directory with atomic replacement. After runtime restart, active checkpoints are reported as interrupted; no silent re-execution. Explicit start revalidates the current graph and preserves required acceptance IDs from the previous checkpoint. Repair budgets are per explicit run. The checkpoint is not an authorization credential. Runtime deployment must use a single authoritative process for a given node/store, consistent with existing RWMCP state stores.

### Example prompt (natural-language convention)

 /goal start
 Project: <authorized repository>
 Objective: Implement the approved change and verify behavior.
 Constraints: Preserve production logic and API; use the project skill; isolated branch only.
 Acceptance: build and named regression tests pass; evidence and diff available.
 Budget: 32 waves, 60 minutes, up to 2 software repair cycles.
 Never flash, deploy, push, alter hardware, or change permissions without separate approval.

The slash-style command is a convention interpreted by the connected assistant. The backend adapts within explicitly approved repair templates; arbitrary model-driven replanning of the whole goal is not implemented. Workers must already be configured and authorized.
