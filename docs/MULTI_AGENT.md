# Multi-agent design

## Goal

Allow multiple MCP-compatible AI clients to use the same workstation control plane without coupling the core to ChatGPT, Codex, Claude, Cursor, or any other vendor.

## Two distinct problems

### Multi-client access

Several AI clients can independently connect to Remote Workstation MCP and invoke the same typed capabilities. This is supported now through standard MCP transports and dedicated client profiles.

### Human-managed multi-chat workflow (v0.20 development)

The preferred ChatGPT Web scaling model is **multiple user-opened conversations**, each with its own explicit Work Session and isolated worktree when writable work is required.

RWMCP does not spawn ChatGPT conversations and does not decide which conversation should own engineering work. The human/controller chooses the split; RWMCP exposes deterministic state so those conversations do not silently collide.

Typical flow:

```text
Human
  +-- Chat A -> Work Session A -> Worktree A
  +-- Chat B -> Work Session B -> Worktree B
  +-- Chat C -> read/review session
                    |
                    v
             RWMCP coordination
```

Use:

1. `project_status(workspace, projectPath)` to inspect caller-owned sessions, current task labels, dirty worktrees, shared-worktree conflicts, stale/idle state and mechanical duplicate-task-label signals.
2. Explicitly choose an existing session or create a new one. RWMCP does not auto-select a session or task.
3. `work_session_resume(sessionId)` to receive the bounded Context Capsule, owned runtime state and same-project coordination snapshot in one read-only handoff call.
4. Use `work_session_checkpoint(..., currentTask: "...")` to publish the task label currently owned by that conversation. Use `currentTask: null` to release the label when finished.
5. Before closing or cleaning stale work, call `work_session_lifecycle_preview(sessionId)`. The preview reports only mechanical blockers and never stops resources, closes sessions or removes worktrees.

Duplicate task labels are an advisory overlap signal, not proof of a conflict. ChatGPT Web/human judgement decides whether two sessions should continue, coordinate, or change scope.

### Agent-to-agent orchestration

v0.19 provides **Controlled Worker Orchestration** without making provider identity an authority source:

- Project Session Groups coordinate caller-owned Work Sessions that already belong to the same project.
- Worker Provider Registry reports optional provider descriptors/status and may hold runtime-registered dispatch adapters.
- MCP cannot register providers. `worker_provider_list` remains read-only.
- a delegated task must already exist in a caller-owned Work Objective and persist a `worker-provider` binding containing only `providerId`;
- `work_objective_execute_task` remains the execution entry point and accepts identifiers only;
- Scheduler Awareness, TaskExecutionCoordinator, resource leases/node interlocks and durable Task Attempts remain mandatory.

Direct MCP control remains the primary independent path. If every provider is unavailable, normal typed MCP control continues to work; orchestration merely reports `waiting-provider` for affected delegated tasks.

### Optional local Codex worker

From v0.23, a local `codex-local` implementation worker is enabled only by the workstation owner through the loopback Control Center Execution Policy. Legacy `RWMCP_CODEX_WORKER_ENABLED` environment flags are intentionally ignored so a background/runtime environment cannot silently consume Codex quota. `RWMCP_CODEX_EXECUTABLE` may still point to an absolute Codex CLI path; otherwise RWMCP resolves `codex` from `PATH`.

This provider is intentionally narrow:

- the registry remains empty when owner-local Control Center enablement is off;
- Codex receives one already-selected Work Objective task, never authority to select the next task;
- an isolated Work Session Git worktree is mandatory;
- dispatch requests `workspace-write` sandboxing, approval policy `never`, ephemeral execution and no web search;
- the provider never pushes, merges, tags, releases, deploys or edits owner policy/security configuration by design;
- ChatGPT Web reviews the resulting Git evidence and remains responsible for accepting, rejecting or revising the change;
- if the installed Codex CLI cannot honor the requested write sandbox, the dispatch is reported as blocked rather than widening permissions;
- the Control Center owns the default RWMCP-only / Codex-only / Both policy and budgets; an explicitly allowed Work Session override cannot enable Codex globally or change owner budgets;
- provider quota/rate-limit failures can latch the effective policy to RWMCP-only with an auditable reason, while a per-Work-Session task budget affects only that Work Session.

## Concurrency today

Every `fs_read` returns a SHA-256. `fs_write` and `fs_patch` accept `expectedSha256`. Clients should use it whenever modifying a file they previously read.

A mismatch means:

```text
another actor changed the file
        -> re-read
        -> review current state
        -> recompute patch
```

It must not be treated as permission to force-overwrite newer work.

For long-running processes, `process_read_since` lets each client maintain its own output cursors rather than repeatedly consuming the entire captured stream.

## Client profiles and audit

Dedicated integrations should use distinct profile labels:

```text
chatgpt-main
codex-main
claude-main
cursor-main
```

with:

```text
RWMCP_CLIENT_ID=<profile-id>
RWMCP_CLIENT_TYPE=<client-family>
```

Audit records include these labels.

These labels are **not cryptographic authentication**. They become useful security context only when the local owner controls the process profile and/or a trusted transport maps an authenticated client to that profile.

## Full-control sessions

A v0.5 full-control lease may be bound to one client profile ID. This reduces accidental sharing of an elevated session between dedicated profiles.

Recommended practice:

1. never issue one broad full-control lease for several agents at once;
2. use short TTLs;
3. bind the lease to the intended dedicated profile;
4. revoke after the task;
5. review audit records;
6. keep raw shell disabled unless the workflow actually needs it.

## Worktree isolation today

SHA-256 checks protect individual files but do not solve repository-level conflicts. Writable Work Sessions use session-owned sibling Git worktrees and isolated build directories; worktree-bound v0.19 providers must reuse those same boundaries rather than inventing a second isolation model:

```text
repository/
  main/
  worktrees/
    codex-task-001/
    claude-review-002/
    gpt-fix-003/
```

Target flow:

```text
request
  -> create isolated worktree
  -> assign one agent/session
  -> edit/build/test
  -> produce diff/commit
  -> review
  -> merge or discard
```

## Future authenticated authorization

The target policy model can evolve toward authenticated principals and roles, for example:

```yaml
clients:
  coding-agent:
    role: developer
    permissions:
      - filesystem.read
      - filesystem.write
      - process.execute
      - git.read

  reviewer-agent:
    role: reviewer
    permissions:
      - filesystem.read
      - git.read
```

This is a roadmap contract, not part of the v0.5 policy parser. Authorization must be based on a trusted identity source, not a name supplied by the model.

## Agent orchestration boundary

Controlled orchestration may look like:

```text
Owner / lead agent
        |
        +--> Codex coding task
        +--> Claude review task
        +--> another specialist agent
                    |
                    v
          Remote Workstation MCP
```

The orchestrator may decide who should do work, but every workstation action is still constrained by local policy. Delegation must never imply permission escalation.

## ChatGPT Web multi-agent workflow (Windows v0.71.x)

ChatGPT Web is the **lead planner and acceptance reviewer**. RWMCP is the
deterministic execution and state control plane, not a second undisclosed LLM
planner. `full_control` does **not** bypass ChatGPT's own Allow confirmation.

Use this read-only readiness sequence before promising parallel AI work:

1. `chatgpt_web_status` for secure tunnel, principal and runtime health.
2. `worker_provider_list` for actual Codex and Antigravity readiness.
3. `codex_account_broker_status` for Cockpit pool constraints, without secrets.
4. `worker_route_plan(intent="coding")` and
   `worker_route_plan(intent="frontend-ui")` for advisory fallback paths.
5. `project_status(workspace="projects", projectPath="<repository>")`
   to spot conflicting sessions/worktrees and concurrent engineering work.

For one **bounded** objective:

```text
ChatGPT Web
  -> work_session_create(projectPath=..., workspace="projects")
  -> work_session_worktree_prepare(sessionId, startPoint=<verified release>)
  -> work_objective_create(sessionId, name=..., objective=...)
  -> work_objective_decompose(
       objectiveId, workSessionId,
       tasks=[
         {key:"backend", intent:"coding", execution:{kind:"auto-worker"}},
         {key:"ui", intent:"frontend-ui", execution:{kind:"auto-worker"}},
         {key:"review", intent:"review", dependsOn:["backend","ui"],
          execution:{kind:"auto-worker"}}
       ])
  -> work_objective_dispatch_wave(objectiveId, workSessionId, maxParallel=2)
  -> work_objective_summary(objectiveId, workSessionId)
  -> work_objective_attempts(workSessionId, objectiveId)
  -> inspect diffs, build/tests, human approval for irreversible operations
```

**Do not assume all tasks in this example run at once.** AI worker-provider
tasks are serialized within the **same** Work Session because they share one
writable worktree. `maxParallel` (1-4) applies to compatible independent
deterministic operations and does not authorize simultaneous writers.
To truly execute independent coding agents simultaneously, create **separate**
owner-scoped Work Sessions with separate worktrees, dispatch each objective
independently, and aggregate their commits/diffs only after review.
`project_session_group_create` groups coordination metadata but does not
acquire new execution rights or implicitly schedule work.

**Capacity/availability behavior:** `auto-worker` uses current owner/session
target policy and provider status; within a single decomposition batch, each
planned assignment reserves one slot of the configured session/daily target
budget. A ready alternate can replace an exhausted preferred worker; if all
allowed AI targets are disabled or over budget, decomposition fails atomically
(`NO_AI_TARGET_CAPACITY`) rather than persisting an impossible assignment.
Offline but otherwise permitted providers may remain waiting until available.
This is planning protection, not a concurrency or spend guarantee: the
authoritative dispatch-time policy rechecks live limits before execution.

If `codex_account_broker_status` reports a blocked Cockpit native gateway,
do not retry a failed Codex task indefinitely. Fix the owner's API gateway
configuration and recheck health, or allow bounded Antigravity/direct work as
configured. Never print credentials or silently switch to a different account.

For progress efficiency, use detached `work_objective_dispatch_wave` and
periodic `work_objective_summary` rather than keeping a long ChatGPT/MCP call
open for an entire worker run. Respect each task's durable attempts, resource
leases, retry/cancellation policy and approval boundaries.

**Limitations:** RWMCP does not spawn additional ChatGPT conversations,
control the ChatGPT product's own agent execution, or click Allow for the user.
A separate optional Chrome Approval Voice Alert can *notify* the owner when
a visible UI confirmation appears; that is independent of worker orchestration.


### Antigravity headless read-scope preflight (Windows)

An Antigravity CLI status of `available` confirms that the executable and
sandbox automation mode are configured; it does **not** prove the CLI may read
every future isolated Work Session. Before executing an Antigravity worker,
RWMCP now checks that the owner's existing `permissions.allow` in
`~/.gemini/antigravity-cli/settings.json` contains a directory-scoped
`read_file(<absolute-worktree-or-ancestor-path>)` entry covering that exact
assigned worktree. The check is read-only and precedes launching the model.
If there is no matching grant, the worker fails immediately with
`ANTIGRAVITY_WORKTREE_READ_SCOPE_REQUIRED`, without spending an agent turn.
Other workers and direct RWMCP file tools retain their separate policies.

When this occurs, the **owner** must review the requested project and,
if appropriate, separately authorize the narrowest possible directory in
the Antigravity CLI configuration. For example, only after reviewing a
specific project, the owner may add a rule in the form
`read_file(C:/Users/<owner>/Documents/RemoteWorkspaces/<specific-worktree>)`.
Do **not** add a machine-wide rule, inject permissions on behalf of the owner,
run `--dangerously-skip-permissions`, or change UAC/Administrator settings.
A worker's actual CLI-side sandbox and allow rules remain authoritative;
this is an early scope-coverage check, **not** permission issuance or a
guarantee that all future file operations are authorized.

For read-only audit tasks, the owner need only authorize read access,
not `write_file` or unrestricted terminal execution. Keep Work Session
isolation and independently review agent results even when dispatch succeeds.

---

The following sections preserve the autonomous delegated Goal protocol and its acceptance history.

## Autonomous Goal Loop (experimental V3)

### Contract

ChatGPT interprets the user prompt, project scope, constraints and acceptance criteria. The workstation runs the approved DAG independently of the initiating request. The loop is bounded, owner/session scoped and uses existing scheduler, worktree, leases, interlocks, provider policy and durable Task Attempts. The assistant does not continue reasoning inside an inactive ordinary chat.

#### Launch sequence

1. Verify node identity and workspace; create/resume an explicit Work Session and prepare its isolated Git worktree.
2. Create an Objective containing the original goal and acceptance criteria.
3. Decompose into implementation and verification tasks. For repairable verification, use an existing AI source-edit task as a direct dependency; bind the verification to the exact session worktree, not the original repository.
4. Call work_goal_start with the session/objective IDs, maxWaves (32 default), maxMinutes (60 default), maxParallel (1 default). Optional maxRepairs (0 default, 0–8), repairRules (verificationTaskId/templateTaskId pairs), acceptanceTaskIds (explicit isolated software verification tasks).
5. Observe work_goal_status and work_objective_summary/attempts/timeline. Use work_goal_pause to pause after the current wave; work_goal_resume resumes the same run with its original budget. Review checkpoint and attempts before restart.

#### Bounded adaptive correction

With opt-in repair rules, a single failed verification from the allowlist (firmware.build, platformio.build, ros2.build, ros2.test) may trigger an atomic graph update. The failed generation must have a matching durable failed Task Attempt and Workflow Run. The repair is a new source-edit task using an existing succeeded Codex/Antigravity template's scope and execution binding, with instructions to diagnose and correct the software failure. The same verification task is advanced to a fresh generation and depends on the repair. The old attempt remains immutable. No arbitrary AI-produced graph mutations, provider registration, permissions, new goals or hardware replay are permitted.

Blocked, cancelled, missing evidence, non-isolated paths, failed repair workers, multiple simultaneous failures, modified plans and exhausted repair or wave budgets stop rather than blindly retry. A build/test failure may still be non-code-related (e.g. unavailable toolchain); the repair worker must stop on an environmental or authority blocker. The elapsed-time limit and pause take effect between waves, not by hard-preempting a running worker.

#### Evidence and checkpoints

Configured acceptance IDs and repair-rule verification IDs require matching successful current-generation Task Attempt and Workflow Run records. Verification must start after all source-edit/repair tasks finish; stale evidence blocks completion. Evidence is scoped to selected software workflows, not proof of full behavioral equivalence or hardware acceptance. Without acceptance IDs, completion means DAG success only.

A latest checkpoint per principal/session/objective is stored in the local goal-checkpoints directory with atomic replacement. After runtime restart, active checkpoints are reported as interrupted; no silent re-execution. Explicit resume revalidates the current graph and preserves the original run budget; explicit new runs have a new budget and retain required acceptance IDs. The checkpoint is not an authorization credential. Runtime deployment must use a single authoritative process for a given node/store, consistent with existing RWMCP state stores.

#### Example prompt (natural-language convention)

 /goal start
 Project: <authorized repository>
 Objective: Implement the approved change and verify behavior.
 Constraints: Preserve production logic and API; use the project skill; isolated branch only.
 Acceptance: build and named regression tests pass; evidence and diff available.
 Budget: 32 waves, 60 minutes, up to 2 software repair cycles.
 Never flash, deploy, push, alter hardware, or change permissions without separate approval.

The slash-style command is a convention interpreted by the connected assistant. The backend adapts within explicitly approved repair templates; arbitrary model-driven replanning of the whole goal is not implemented. Workers must already be configured and authorized.

### V3: reference-driven reliability improvements

| Reference | Design pattern adopted in RWMCP | Source |
| --- | --- | --- |
| OpenAI Agents SDK (TypeScript) | Preserve run identity, turn/wave counters and deadlines on resume; guard execution at the dispatch boundary; trace lifecycle events. | https://github.com/openai/openai-agents-js ; https://openai.github.io/openai-agents-js/guides/running-agents/ |
| LangGraph | Persist execution configuration and state; explicit interrupt/resume with the same identity. | https://github.com/langchain-ai/langgraph ; https://docs.langchain.com/oss/javascript/langgraph/thinking-in-langgraph |
| Microsoft AutoGen | Composable stopping conditions: deadline, repair budget, failed evidence, changed plan and no progress. | https://github.com/microsoft/autogen ; https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/tutorial/termination.html |
| OpenHands | Stop when claimed progress does not correspond to an observed task-state transition. This is a narrow graph-level detector, not full agent-loop semantic analysis. | https://github.com/OpenHands/OpenHands ; https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-sdk/openhands/sdk/conversation/stuck_detector.py |
| Temporal | Separate orchestration from side-effecting activities; persist reservation before dispatch; use existing immutable generation attempts instead of automatic replay. | https://github.com/temporalio/temporal ; https://github.com/temporalio/documentation/blob/main/docs/encyclopedia/retry-policies.mdx |
| OpenAI Codex | Retain scoped coding workers as executors instead of replacing the workstation policy layer. | https://github.com/openai/codex |

References reviewed 2026-12-14. These are architectural references, not dependencies or copied source. Native RWMCP TypeScript services remain authoritative.

#### Resume and trace

- work_goal_resume(workSessionId, objectiveId, runId) restores an explicitly paused or interrupted V3 run with its original wave/repair counts, deadline, repair rules and concurrency settings.
- Time spent paused counts against the original deadline. Wave reservation is persisted before dispatch; an interrupted reserved wave is conservatively counted. Successful generations are not replayed.
- A changed approved plan, running/cancelled task or exhausted budget refuses resume. A V2 checkpoint without execution configuration cannot safely resume; inspect it and explicitly start a new run.
- Starting with newRun=true explicitly replaces a paused/interrupted run's budget; ordinary start refuses accidental reset. An exhausted/terminal run may be explicitly started as a new run. No runtime auto-restart of a goal.
- The status includes a bounded sequence of up to 256 lifecycle events. Task Attempts and Workflow Runs remain the full evidence for task execution. Checkpoint input is validated and bounded, and reads/writes are serialized in one authoritative runtime.
- A terminal status with settling=true is still flushing its final checkpoint; wait until settling=false before issuing start/resume. Pause is cooperative.
- Before each execution, an atomic task-store guard verifies the approved plan hash and the actual task binding. This prevents stale scheduler snapshots from starting changed plans. In-flight operations remain subject to existing cancellation/policy mechanisms.
- The graph-level no-progress guard requires each selected READY task to reach a durable terminal state of the same generation. It does not certify semantic quality or detect all repeated code edits.

#### Remaining work

This is not the native ChatGPT or Codex goal command. General model-driven replanning, independent semantic review with structured criteria, automatic final re-verification after later edits, and production-runtime integration still need implementation and real provider end-to-end acceptance. No new provider credentials, dependencies, permission grants or automatic production deployment are introduced.

### Windows preview acceptance (December 14 build)

From the Goal Engine source root, run npm run build and node scripts/smoke-goal-mcp.mjs.
The smoke uses a real MCP stdio server and real tool registration, Work Session, Objective, Scheduler, Task Attempt and Goal Loop code. Its fixture provider runs two dependent operations and verifies pause/resume, unchanged run ID and deadline, and exactly one dispatch per task. It creates a temporary configuration root and removes it afterwards. It does not use real AI accounts, hardware or the active tunnel.

For the installed 0.71.2-dev.20261201 Windows base, scripts/stage-goal-preview.mjs accepts the installed package path and a NEW preview directory. It verifies baseline compiled modules against the known Git source before overlaying Goal-related modules, preserving unrelated December 1 modules. It does not modify current.txt, previous.txt, settings, permission grants, services or secure tunnel. Use node scripts/smoke-goal-mcp.mjs from the preview directory to repeat the test. The manifest records source commit and module hashes. This is a local engineering preview, not an official signed/released update. Activate a production update only through the owner-managed official release process.

Goal /goal start is a natural-language convention, not a built-in ChatGPT slash command. Actual ChatGPT Web usage requires the new tools to be exposed by a supported installed runtime and refreshed app tool definitions. The fixture test cannot prove real model-driven planning, provider authentication or semantic acceptance.

---

Direct Goal uses the same Work Session infrastructure, but ChatGPT is the only planner and editor.

## ChatGPT Direct Goal V1

### Intent
The ChatGPT client is the sole reasoning and coding controller. RWMCP is the
bounded action and evidence runtime. Direct mode never invokes Codex,
Antigravity, another model, or the delegated Goal Loop.

This is a prompt convention, not a native /goal command. A plugin cannot
guarantee a new ChatGPT turn after a response terminates. The operator can
resume using the same Work Session and run ID. Within the turn, ChatGPT
should continue calling tools without asking the user to say "continue" after
every step. It must stop on a real blocker, the action/deadline budget, or
platform interruption; a checkpoint is not a background AI job.

### Architecture
- DirectGoalStore: versioned Zod-validated state, per principal/session key,
  bounded atomic replacements and action reservation before side effects.
- DirectGoalController: owner-scoped isolated worktree; approved existing
  editable and protected file manifests, expected SHA-256 patch, typed build
  and test, explicit workflow evidence, checkpoint, pause and resume.
- DirectFailure: bounded heuristic classifier, source vs environment vs
  policy vs unknown; non-source failure is blocked, not automatic code repair.
- Direct Goal Monitor: loopback Control Center read-only route /direct-goals
  with token-protected /api/direct-goals; no raw source or logs.
- MCP tools: work_direct_goal_start/status/edit/verify/checkpoint/pause/resume/complete.

### Protocol
1. Create an explicit Work Session and prepare its isolated Git worktree.
2. Start with user-authorized objective, editable existing files, protected
   test/build files and typed criteria. Choose maxActions and maxMinutes.
3. Read the exact worktree files with fs_read. Use work_direct_goal_verify
   to obtain a diagnostic. For source failures use work_direct_goal_edit
   with exact one-match patch and current SHA-256. Re-verify.
4. On success, complete only when all criteria have successful durable
   workflow records against the current approved manifest. Review semantics
   separately. Pause/checkpoint and resume using the original run identity.
5. Never delegate or reset budgets without user authorization.

### Safety and boundaries
- No new file creation, arbitrary shell, hardware, deployment or Git push
  through these tools. Existing owner-approved tools remain separate; they
  are not automatically governed by this ledger.
- Evidence covers only explicitly declared files and typed workflow status,
  not the entire tree, external dependencies or semantic correctness.
  Include all inputs and test/build definitions in the approved manifest.
- Existing filesystem/path/policy and typed workflow checks still apply.
  The service serializes its own calls, not external processes, and is not
  a security sandbox. Use a dedicated worktree and avoid concurrent writers.
- Interrupted pending actions require inspection and explicit acknowledgement;
  they are never replayed automatically. The budget controls action starts,
  not hard cancellation of an in-flight workflow. One authoritative runtime.
- Source failure classification is heuristic; unknown failures block.
  Existing Delegated Goal behavior is unchanged.
- No native model-turn continuation or MCP sampling assumption. The MCP
  sampling capability is client-dependent and not a guaranteed ChatGPT Web
  feature.

### Verification
Build: npm run build
Unit: node --import tsx --test tests/direct-goal.test.ts
Windows integration: node scripts/smoke-direct-goal-mcp.mjs
The integration uses disposable configuration, a Git worktree, real CMake,
Ninja and GCC, real MCP stdio tools, a client-supplied exact patch, and
immutable compile/run assertions. It never dispatches a worker. Override
DIRECT_TEST_CMAKE, DIRECT_TEST_NINJA, DIRECT_TEST_CC with local executable
paths if necessary. This is a wire-level acceptance test, not proof that
ChatGPT can initiate a new model turn independently.

### Design references (reviewed 2026-12-14)
- OpenAI plugin MCP server: https://developers.openai.com/plugins/build/mcp-server
- LangGraph synchronous checkpoints: https://docs.langchain.com/oss/javascript/langgraph/thinking-in-langgraph
- MCP client capability negotiation: https://ts.sdk.modelcontextprotocol.io/capabilities
No dependencies or source copied from these projects.

### Toolchain discovery (Windows build preview, 2026-12-15)

CMake, Make and PlatformIO build adapters use a dedicated bounded resolver.
Selection precedence: explicit absolute owner executable override, absolute PATH
entries, then documented standard install roots. CMake and Ninja inspect
Program Files, Espressif tools/<tool>/<version> and the user's .espressif
tools directories; PlatformIO checks the owner's .platformio/penv launcher.
GCC and Ninja can be discovered for diagnostics, but existing configured CMake
projects retain their selected compiler and generator; no automatic compiler
switch or configuration is performed. Keil and ESP-IDF retain their existing
provider-specific discovery. Multiple executable versions in one versioned root
are rejected until the owner selects a path. No global PATH changes, package
installation, hardware actions or arbitrary project-directory searches occur.

Owner startup environment overrides (absolute executable paths):
RWMCP_CMAKE_EXECUTABLE, RWMCP_NINJA_EXECUTABLE, RWMCP_GCC_EXECUTABLE,
RWMCP_MAKE_EXECUTABLE, RWMCP_PLATFORMIO_EXECUTABLE.
Missing/invalid overrides fail rather than silently falling back. The resolver
does not change owner policy or grant new permissions. Known roots are not a
security sandbox; executable trust remains the owner's responsibility.

For a PATH-independent test on Windows, set DIRECT_TEST_NO_TOOL_PATH=1 for
the smoke process only, then run node scripts/smoke-direct-goal-mcp.mjs.
The test explicitly configures its temporary CMake cache with absolute compiler
and generator paths, then calls Direct Goal verification through MCP with the
tool directories excluded from the child PATH. The fixture does not run
PlatformIO builds or mutate shared package caches.

### Cross-platform and Node project verification (2026-12-15)

The same Direct Goal protocol can verify CMake/GNU Make projects and existing
Node.js package build/test scripts. For Node projects select `node.build` and
`node.test`, and list `package.json` and `package-lock.json` as protected
files. Include test files and all relevant configuration in the protected
manifest as well. The adapter requires the exact caller-owned worktree,
accepts no arbitrary arguments, resolves npm's JS CLI from the running Node
installation (or an owner-selected absolute RWMCP_NPM_CLI path), and invokes
only the existing selected script. npm pre/post lifecycle scripts are disabled;
no dependency installation is performed. The child PATH includes the running
Node directory, without mutating global PATH. Project scripts are executable
code, not a security sandbox: only run owner-approved repositories.

Repeated source failures for the same criterion and unchanged manifest block
the run; explicit resume with a revised repair plan is required. Portable
manifest paths reject Windows device names, control characters, prototype
keys and non-NFC aliases. Existing valid V1 state remains readable. A previous
runtime that predates node.build/node.test cannot resume goals containing
these new criteria; preserve their state when rolling back.

Smoke: `DIRECT_TEST_BUILD_PROVIDER=node` tests real npm build/test scripts,
a deliberately failed immutable assertion, client patch, re-verification and
two durable criteria. Default compiler smoke uses CMake/Ninja on Windows
and GNU Make/GCC on Linux. Neither dispatches an AI worker. CI has dedicated
Windows/Ubuntu matrix coverage. A successful smoke is not a live deployment
or proof of independent model-turn continuation.

### Direct Goal continuation protocol (2026-12-15)

Every Direct Goal mutation and status returns a structured continuation envelope.
Dispositions: verify, repair, complete, hold, stop. Only verify and complete
provide a deterministic next tool and arguments. Repair requires ChatGPT to
inspect diagnostics and supply a scoped patch. The optional expectedRevision
precondition rejects stale client actions before consuming budget or mutating
source. Existing clients may omit it for backwards compatibility. A later
scheduled/client turn must read current status and pass the observed revision.
Pending or interrupted operations are not replayed; pause, blocker, deadline,
budget and completed states never trigger a new goal. Completion still performs
fresh evidence/manifest validation. The server does not dispatch an AI model,
schedule browser activity, or promise another ChatGPT turn. Official client-side
scheduling or a supported trigger is a separate integration boundary; a scheduled
turn must honor owner authorization, connector availability and all goal budgets.

### Cross-turn execution lease (opt-in)

Set leaseRequired: true in a new Direct Goal spec. Each ChatGPT turn supplies a
fresh UUID as turnId and the observed expectedRevision, then explicitly resumes
to claim a lease bounded to five minutes or the original deadline, whichever
comes first. The current holder may renew via resume; another holder must wait
until expiry or an explicit checkpoint release (releaseLease: true) or pause.
All leased mutations require the matching turnId and revision. The ID is a
cooperative coordination label, not an authorization secret. Existing owner
authentication and policy still apply. A pending or uncertain action is never
automatically replayed after expiry/restart. Explicit reconciliation is needed.
Completion releases the lease. A read-only status call without a matching turnId
does not suggest an executable mutation for a leased goal. This protects clients
sharing one server runtime and its serialized store; it is not a distributed
lock for multiple independent server processes or a restriction on raw shell.
Older runtime schemas cannot read lease-enabled records, so keep their state
separate during rollback. DIRECT_TEST_TURN_LEASE=1 exercises the optional lease
over actual MCP tool calls in the compiler/Node smoke.

### Hybrid Goal Execution

The active ChatGPT turn is the primary executor: continue eligible analyze,
edit, verify and review steps immediately while time and action budgets permit.
Official scheduled tasks are fallback recovery only, not mandatory phase gates.
Do not wait for a scheduled turn when the current turn can safely proceed.
The read-only scheduledHandoff contract returns resume, wait, review or stop.
Resume requires an active leased-mode goal, no live lease or unresolved action,
a fresh client-generated turn UUID and the observed revision. The resumeArgs
never acknowledges uncertain work. In-flight execution or a held lease means
wait; manual pause, blocked/interrupted state, unresolved actions or unavailable
evidence mean review. Terminal state, deadline or exhausted actions mean stop.
Checkpoint and release the lease only when handing off unfinished work safely.
The fallback must re-read state, use the same run, preserve budgets and stop
its own schedule at terminal state when the official client supports it.
No server-side model invocation, browser impersonation or guaranteed immediate
cross-turn trigger is provided. Hourly scheduled recovery can leave idle gaps.
### Verification dependency graph

A Direct Goal criterion may declare dependsOn (up to 15 other criterion IDs,
with at most 16 criteria total). Unknown, duplicate and cyclic edges are
rejected at start and on state load. The approved graph remains immutable.
Continuation selects a ready criterion rather than blindly using list order.
Before executing a dependent workflow, its prerequisites must have durable
successful evidence for the current protected/editable manifest. Re-running a
prerequisite invalidates its transitive downstream evidence even on success.
A successful result cannot precede its prerequisite's action in durable state.
Status revalidates recorded evidence while idle and exposes evidenceFreshness;
its readyCriteria and next action reflect that read-only observation. A later
action still checks the manifest and revision. External changes may occur
after status; this is not an operating-system snapshot or sandbox. Old
independent criteria remain compatible, but older runtime schemas cannot read
records containing dependsOn. This is a bounded verification DAG, not an
arbitrary task planner or autonomous model scheduler.
### Approved file lifecycle

Optional immutable fileLifecycle declares at most 16 exact paths and create or
delete intent, disjoint from editable/protected paths. At start, create targets
must be absent, delete targets must exist, and parents must already exist.
work_direct_goal_file requires the existing write scope and normal revision and
lease checks. Create is exclusive, bounded UTF-8 text (64 KiB or lower policy
limit), never overwrites, and may be patched later. Delete checks the exact
current SHA-256 against a regular blob in the current worktree Git HEAD. It
refuses uncommitted content, aliases, hardlinks and recursive deletion. The
rollback commit is persisted in the pending action before unlinking; restore
from that commit explicitly if needed. Checkout filters or CRLF bytes that
differ from the committed blob intentionally cause refusal. Absence is hashed
as null in the manifest; completion requires the requested final existence
state and all fresh evidence. No raw shell or concurrent out-of-band edits are
protected by the cooperative goal lease; OS-level TOCTOU isolation is not
claimed. Retain Git objects needed for rollback. Old records still load; older
runtime schemas cannot load lifecycle-enabled records. DIRECT_TEST_FILE_LIFECYCLE=1
exercises create/delete, rejected overwrite, rejected uncommitted deletion,
protected files, rollback commit recovery and complete via real MCP.

### Hybrid recovery at the action budget boundary

A released or expired lease can be reclaimed at the exact action cap only to
complete a goal with current evidence for every approved criterion and no pending
file lifecycle intent. No further edit, verification or checkpoint is permitted
at that cap. A stale manifest or incomplete file intent fails closed without
persisting a new lease or revision. Idle leased status validates the protected
manifest even before the first successful verification. Deadline and uncertainty
rules still apply; the fallback never resets either budget or invokes a model.

### Typed workflow diagnostic recovery

Classify only failed or blocked step diagnostics and typed result envelopes.
Inspect error and stderr independently of verbose stdout; use explicit error
lines from stdout, excluding test labels. Ignore successful steps, command
arguments and unrelated workflow metadata. Typed timeouts remain environment
failures; ambiguous results remain unknown and require explicit review.
Persist a bounded redacted diagnostic summary with the workflow evidence ID,
not the serialized command envelope. Log recognition is advisory and never
relaxes permission checks or proves source correctness. Truncated, unfamiliar
or ambiguous diagnostics may require reading the full workflow evidence.

### Owner-local multi-goal monitoring

The existing read-only Goal Control Center groups up to 100 readable recorded
goals by scheduled handoff decision. It displays action budget, deadline,
lease expiry and observation time, with a local handoff filter. These counts
cover displayed records only; corrupt records and truncation are reported.
The monitor never exposes resume arguments or lease-holder IDs and never
dispatches, resumes or edits a goal. Recorded readiness does not establish
live manifest freshness or in-flight work: re-read MCP status before acting.
### Bounded dynamic verification planning

A leased active goal may revise its existing verification DAG through the
optional checkpoint plan. The order must be a permutation of all approved
criterion IDs; addDependencies may add at most eight new edges per revision.
No criterion, workflow, file approval, objective, deadline or action cap may
be removed or replaced. A cyclic, duplicate, stale or unaffordable revision
is rejected without consuming an action. The controller revalidates the
protected manifest and invalidates evidence for affected criteria and their
downstream dependents, retaining current unaffected evidence. Reordering
alone retains current evidence. The revision costs one checkpoint action and
records old/new plan digests. The remaining-budget check is a lower bound,
not a prediction of repair cost. Existing checkpoints are unchanged.
Only the client decides and requests revisions; no model is invoked.

### Cooperative interlock journal writers

Workflow interlock mutations serialize across cooperating runtimes using the
adjacent work-session-interlocks.json.write-lock directory. The lock protects
only the short read/modify/replace transaction, not the build itself.
Contention is bounded; invalid records or an outstanding writer lock must not
be interpreted as an idle node. A crash may leave a writer directory behind:
stop conflicting writers, inspect its owner metadata and journal, and recover
explicitly. Never steal the lock automatically or delete a live interlock.
This is cooperative journal integrity, not an OS sandbox or an atomic global
restart-versus-workflow admission protocol. Older runtimes do not participate;
mixed-version writers and manual external mutations remain unsupported.

### Bounded manifest I/O

Direct Goal reads the approved source and protected manifest in sorted batches
of at most four concurrent read-only operations. Lifecycle paths are checked
in a separate sorted phase, after protected hashes are validated. Each batch
settles before errors propagate; the resulting digest retains its original
ordering and encoding. No hashes are cached or reused across action boundaries.
This reduces serial I/O waits, not the number of required checks. It does not
provide an atomic filesystem snapshot against external writers.
