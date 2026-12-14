# Autonomous Goal Loop (experimental V3)

## Contract

ChatGPT interprets the user prompt, project scope, constraints and acceptance criteria. The workstation runs the approved DAG independently of the initiating request. The loop is bounded, owner/session scoped and uses existing scheduler, worktree, leases, interlocks, provider policy and durable Task Attempts. The assistant does not continue reasoning inside an inactive ordinary chat.

### Launch sequence

1. Verify node identity and workspace; create/resume an explicit Work Session and prepare its isolated Git worktree.
2. Create an Objective containing the original goal and acceptance criteria.
3. Decompose into implementation and verification tasks. For repairable verification, use an existing AI source-edit task as a direct dependency; bind the verification to the exact session worktree, not the original repository.
4. Call work_goal_start with the session/objective IDs, maxWaves (32 default), maxMinutes (60 default), maxParallel (1 default). Optional maxRepairs (0 default, 0–8), repairRules (verificationTaskId/templateTaskId pairs), acceptanceTaskIds (explicit isolated software verification tasks).
5. Observe work_goal_status and work_objective_summary/attempts/timeline. Use work_goal_pause to pause after the current wave; work_goal_resume resumes the same run with its original budget. Review checkpoint and attempts before restart.

### Bounded adaptive correction

With opt-in repair rules, a single failed verification from the allowlist (firmware.build, platformio.build, ros2.build, ros2.test) may trigger an atomic graph update. The failed generation must have a matching durable failed Task Attempt and Workflow Run. The repair is a new source-edit task using an existing succeeded Codex/Antigravity template's scope and execution binding, with instructions to diagnose and correct the software failure. The same verification task is advanced to a fresh generation and depends on the repair. The old attempt remains immutable. No arbitrary AI-produced graph mutations, provider registration, permissions, new goals or hardware replay are permitted.

Blocked, cancelled, missing evidence, non-isolated paths, failed repair workers, multiple simultaneous failures, modified plans and exhausted repair or wave budgets stop rather than blindly retry. A build/test failure may still be non-code-related (e.g. unavailable toolchain); the repair worker must stop on an environmental or authority blocker. The elapsed-time limit and pause take effect between waves, not by hard-preempting a running worker.

### Evidence and checkpoints

Configured acceptance IDs and repair-rule verification IDs require matching successful current-generation Task Attempt and Workflow Run records. Verification must start after all source-edit/repair tasks finish; stale evidence blocks completion. Evidence is scoped to selected software workflows, not proof of full behavioral equivalence or hardware acceptance. Without acceptance IDs, completion means DAG success only.

A latest checkpoint per principal/session/objective is stored in the local goal-checkpoints directory with atomic replacement. After runtime restart, active checkpoints are reported as interrupted; no silent re-execution. Explicit resume revalidates the current graph and preserves the original run budget; explicit new runs have a new budget and retain required acceptance IDs. The checkpoint is not an authorization credential. Runtime deployment must use a single authoritative process for a given node/store, consistent with existing RWMCP state stores.

### Example prompt (natural-language convention)

 /goal start
 Project: <authorized repository>
 Objective: Implement the approved change and verify behavior.
 Constraints: Preserve production logic and API; use the project skill; isolated branch only.
 Acceptance: build and named regression tests pass; evidence and diff available.
 Budget: 32 waves, 60 minutes, up to 2 software repair cycles.
 Never flash, deploy, push, alter hardware, or change permissions without separate approval.

The slash-style command is a convention interpreted by the connected assistant. The backend adapts within explicitly approved repair templates; arbitrary model-driven replanning of the whole goal is not implemented. Workers must already be configured and authorized.

## V3: reference-driven reliability improvements

| Reference | Design pattern adopted in RWMCP | Source |
| --- | --- | --- |
| OpenAI Agents SDK (TypeScript) | Preserve run identity, turn/wave counters and deadlines on resume; guard execution at the dispatch boundary; trace lifecycle events. | https://github.com/openai/openai-agents-js ; https://openai.github.io/openai-agents-js/guides/running-agents/ |
| LangGraph | Persist execution configuration and state; explicit interrupt/resume with the same identity. | https://github.com/langchain-ai/langgraph ; https://docs.langchain.com/oss/javascript/langgraph/thinking-in-langgraph |
| Microsoft AutoGen | Composable stopping conditions: deadline, repair budget, failed evidence, changed plan and no progress. | https://github.com/microsoft/autogen ; https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/tutorial/termination.html |
| OpenHands | Stop when claimed progress does not correspond to an observed task-state transition. This is a narrow graph-level detector, not full agent-loop semantic analysis. | https://github.com/OpenHands/OpenHands ; https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-sdk/openhands/sdk/conversation/stuck_detector.py |
| Temporal | Separate orchestration from side-effecting activities; persist reservation before dispatch; use existing immutable generation attempts instead of automatic replay. | https://github.com/temporalio/temporal ; https://github.com/temporalio/documentation/blob/main/docs/encyclopedia/retry-policies.mdx |
| OpenAI Codex | Retain scoped coding workers as executors instead of replacing the workstation policy layer. | https://github.com/openai/codex |

References reviewed 2026-12-14. These are architectural references, not dependencies or copied source. Native RWMCP TypeScript services remain authoritative.

### Resume and trace

- work_goal_resume(workSessionId, objectiveId, runId) restores an explicitly paused or interrupted V3 run with its original wave/repair counts, deadline, repair rules and concurrency settings.
- Time spent paused counts against the original deadline. Wave reservation is persisted before dispatch; an interrupted reserved wave is conservatively counted. Successful generations are not replayed.
- A changed approved plan, running/cancelled task or exhausted budget refuses resume. A V2 checkpoint without execution configuration cannot safely resume; inspect it and explicitly start a new run.
- Starting with newRun=true explicitly replaces a paused/interrupted run's budget; ordinary start refuses accidental reset. An exhausted/terminal run may be explicitly started as a new run. No runtime auto-restart of a goal.
- The status includes a bounded sequence of up to 256 lifecycle events. Task Attempts and Workflow Runs remain the full evidence for task execution. Checkpoint input is validated and bounded, and reads/writes are serialized in one authoritative runtime.
- A terminal status with settling=true is still flushing its final checkpoint; wait until settling=false before issuing start/resume. Pause is cooperative.
- Before each execution, an atomic task-store guard verifies the approved plan hash and the actual task binding. This prevents stale scheduler snapshots from starting changed plans. In-flight operations remain subject to existing cancellation/policy mechanisms.
- The graph-level no-progress guard requires each selected READY task to reach a durable terminal state of the same generation. It does not certify semantic quality or detect all repeated code edits.

### Remaining work

This is not the native ChatGPT or Codex goal command. General model-driven replanning, independent semantic review with structured criteria, automatic final re-verification after later edits, and production-runtime integration still need implementation and real provider end-to-end acceptance. No new provider credentials, dependencies, permission grants or automatic production deployment are introduced.

## Windows preview acceptance (December 14 build)

From the Goal Engine source root, run npm run build and node scripts/smoke-goal-mcp.mjs.
The smoke uses a real MCP stdio server and real tool registration, Work Session, Objective, Scheduler, Task Attempt and Goal Loop code. Its fixture provider runs two dependent operations and verifies pause/resume, unchanged run ID and deadline, and exactly one dispatch per task. It creates a temporary configuration root and removes it afterwards. It does not use real AI accounts, hardware or the active tunnel.

For the installed 0.71.2-dev.20261201 Windows base, scripts/stage-goal-preview.mjs accepts the installed package path and a NEW preview directory. It verifies baseline compiled modules against the known Git source before overlaying Goal-related modules, preserving unrelated December 1 modules. It does not modify current.txt, previous.txt, settings, permission grants, services or secure tunnel. Use node scripts/smoke-goal-mcp.mjs from the preview directory to repeat the test. The manifest records source commit and module hashes. This is a local engineering preview, not an official signed/released update. Activate a production update only through the owner-managed official release process.

Goal /goal start is a natural-language convention, not a built-in ChatGPT slash command. Actual ChatGPT Web usage requires the new tools to be exposed by a supported installed runtime and refreshed app tool definitions. The fixture test cannot prove real model-driven planning, provider authentication or semantic acceptance.
