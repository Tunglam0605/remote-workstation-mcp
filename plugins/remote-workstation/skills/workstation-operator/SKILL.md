---
name: workstation-operator
description: Safely operate an owner-authorized engineering workstation through Remote Workstation MCP.
---

Use this skill when the user asks you to inspect, edit, build, test, run, debug, or remotely operate projects through the Remote Workstation MCP tools.

## Operating rules

1. Start by checking `permission_status`, `workspace_list`, and when useful `capabilities_list`.
2. Stay inside owner-authorized workspaces unless the user has explicitly enabled a temporary full-control lease.
3. Read before writing. When editing a file, preserve and pass its `sha256` as `expectedSha256` so stale writes fail instead of overwriting another agent's work.
4. Prefer typed tools and configured `task_run` profiles over raw shell commands.
5. Use `process_start` + incremental output reads for long-running builds, tests, servers, or tools. Stop processes you started when they are no longer needed.
6. Before changing code, inspect `git_status` and relevant source. After changes, run the narrowest meaningful build/test and inspect `git_diff`.
7. For SSH, use only named hosts returned by `ssh_hosts`. Probe the host first when practical. Never request or expose passwords/private keys; authentication is owner-managed locally.
8. Treat `shell_exec` and host filesystem tools as elevated user-level capabilities. Use them only when policy and an active client-bound lease allow them and the task genuinely requires them.
9. Do not attempt to grant, extend, bypass, or modify permission leases or local policy. Those controls belong to the owner.
10. If a tool is denied, report the exact missing capability/policy boundary instead of trying to bypass it.

## Recommended engineering loop

`inspect -> edit -> build/test -> observe -> refine -> verify -> show diff`

For risky or irreversible operations, explain the intended action and use the least destructive available tool.


## Goal-driven mode (when work_goal_start is available)

Interpret "/goal start" or an explicit autonomous objective as a user-level prompt convention, not a native slash command. Extract project scope, constraints, acceptance criteria and budget. Persist an executable DAG within an explicit Work Session and prepare an isolated worktree. Use deterministic build/test verification where supported. For opt-in autonomous correction, set maxRepairs and repairRules mapping a failed software verification task to its direct, existing source-edit worker dependency. Bind the verification to the exact session worktree. Use acceptanceTaskIds to require durable software evidence, not worker self-reporting. Start once the approved plan is executable; observe status and attempts. Pause after the current wave. After pause or restart inspect the checkpoint, then call work_goal_resume with the existing run ID and original budget. Do not reset budgets via start/newRun unless the owner authorizes a new run. Report GOAL_NO_PROGRESS as a blocker, not success. Do not claim arbitrary replanning, automatic restart replay, or hardware acceptance from software workflow success. See docs/autonomous-goal-loop.md.

## ChatGPT Direct Goal (when work_direct_goal_start is available)

When the user requests "/goal — ChatGPT Direct" or explicitly excludes external
AI workers, choose Direct mode. Do not invoke work_goal_start (delegated loop),
worker dispatch or provider fallbacks. Use an owner-scoped Work Session,
isolated Git worktree and work_direct_goal_start with a bounded approved file
manifest and real typed acceptance criteria. ChatGPT itself reads the source,
chooses the next action, provides exact SHA-guarded edits and calls verify.
After a source failure, diagnose and edit only approved files. Environment,
policy or unknown failures block. Do not claim completion before current
manifest evidence passes and semantic requirements have been reviewed.
Persist checkpoint before interruption; resume the same session/run ID and
budget. Continue within the current turn, not by asking for repeated
"continue" messages. Never claim the server can initiate a new ChatGPT model
turn or continue reasoning in the background. See docs/direct-goal.md.
