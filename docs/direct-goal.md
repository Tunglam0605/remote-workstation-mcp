# ChatGPT Direct Goal V1

## Intent
The ChatGPT client is the sole reasoning and coding controller. RWMCP is the
bounded action and evidence runtime. Direct mode never invokes Codex,
Antigravity, another model, or the delegated Goal Loop.

This is a prompt convention, not a native /goal command. A plugin cannot
guarantee a new ChatGPT turn after a response terminates. The operator can
resume using the same Work Session and run ID. Within the turn, ChatGPT
should continue calling tools without asking the user to say "continue" after
every step. It must stop on a real blocker, the action/deadline budget, or
platform interruption; a checkpoint is not a background AI job.

## Architecture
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

## Protocol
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

## Safety and boundaries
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

## Verification
Build: npm run build
Unit: node --import tsx --test tests/direct-goal.test.ts
Windows integration: node scripts/smoke-direct-goal-mcp.mjs
The integration uses disposable configuration, a Git worktree, real CMake,
Ninja and GCC, real MCP stdio tools, a client-supplied exact patch, and
immutable compile/run assertions. It never dispatches a worker. Override
DIRECT_TEST_CMAKE, DIRECT_TEST_NINJA, DIRECT_TEST_CC with local executable
paths if necessary. This is a wire-level acceptance test, not proof that
ChatGPT can initiate a new model turn independently.

## Design references (reviewed 2026-12-14)
- OpenAI plugin MCP server: https://developers.openai.com/plugins/build/mcp-server
- LangGraph synchronous checkpoints: https://docs.langchain.com/oss/javascript/langgraph/thinking-in-langgraph
- MCP client capability negotiation: https://ts.sdk.modelcontextprotocol.io/capabilities
No dependencies or source copied from these projects.

## Toolchain discovery (Windows build preview, 2026-12-15)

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

## Cross-platform and Node project verification (2026-12-15)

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
