# Operations guide

This guide covers the managed Linux/Ubuntu installation path for Remote Workstation MCP v0.5.x.

## 1. Install

```bash
git clone https://github.com/Tunglam0605/remote-workstation-mcp.git
cd remote-workstation-mcp
npm run install:user
```

The installer runs typecheck/tests/build, packs the same installable artifact used by releases, installs a versioned runtime, creates safe local configuration, and starts a `systemd --user` service.

Important paths:

```text
~/.local/share/remote-workstation-mcp/
├── versions/<version>/
├── current -> versions/<version>/
├── previous -> versions/<previous>/
└── runtime/
    ├── audit.jsonl
    └── permission-lease.json   # only while explicitly granted

~/.config/remote-workstation-mcp/
├── policy.yaml
├── hosts.yaml
└── update.env
```

## 2. Run the doctor

After installation, run:

```bash
npm run doctor
```

or from the managed installation:

```bash
node ~/.local/share/remote-workstation-mcp/current/scripts/doctor-user.mjs
```

Machine-readable output:

```bash
node ~/.local/share/remote-workstation-mcp/current/scripts/doctor-user.mjs --json
```

Strict mode returns non-zero for warnings as well as errors:

```bash
node ~/.local/share/remote-workstation-mcp/current/scripts/doctor-user.mjs --strict
```

The doctor checks Node/runtime prerequisites, config presence and permissions, YAML parsing, workspace roots, managed version link, systemd service/timer state, and loopback `/healthz`.

## 3. Validate service health

```bash
systemctl --user status remote-workstation-mcp.service
curl -fsS http://127.0.0.1:8683/healthz
```

Expected health response includes `ok: true` and the installed version.

View logs:

```bash
journalctl --user -u remote-workstation-mcp.service -n 200 --no-pager
journalctl --user -u remote-workstation-mcp.service -f
```

Audit events:

```bash
tail -f ~/.local/share/remote-workstation-mcp/runtime/audit.jsonl
```

## 4. Configure workspaces

Edit:

```text
~/.config/remote-workstation-mcp/policy.yaml
```

Keep each root as narrow as practical. Example:

```yaml
version: 1
mode: workspace

workspaces:
  - id: robotics
    name: Robotics projects
    root: /home/USER/Projects/robotics
    readOnly: false

filesystem:
  maxReadBytes: 1048576
  maxWriteBytes: 1048576

search:
  maxResults: 100
  maxFiles: 5000
  maxFileBytes: 1048576

process:
  allowExecutables: [git, node, npm, npx, python3, cmake, ninja, make]
  inheritEnv: [PATH, HOME, LANG, LC_ALL, TERM, TMPDIR, TMP, TEMP]
  maxOutputBytes: 262144
  maxRuntimeMs: 600000

tasks: {}
fullControl:
  allowRawShell: false
  allowHostFilesystem: false
privileged:
  allowSudo: false
  maxRuntimeMs: 600000
```

After policy changes:

```bash
systemctl --user restart remote-workstation-mcp.service
```

## 5. Configure SSH hosts

Edit:

```text
~/.config/remote-workstation-mcp/hosts.yaml
```

Prefer `ssh-agent` and pre-verify host keys manually before enabling automation.

Test from the workstation first:

```bash
ssh user@host
```

Then use MCP `ssh_probe` before `ssh_exec`.

## 6. Build/test task profiles

Add stable repeated operations to `tasks` instead of asking an AI to reconstruct long command lines every time.

```yaml
tasks:
  app-test:
    program: npm
    args: [test]
    cwd: .
  cmake-build:
    program: cmake
    args: [--build, build]
    cwd: .
```

The program must also be present in `process.allowExecutables`.

## 7. Temporary full user-level control

Keep these gates false during normal operation:

```yaml
fullControl:
  allowRawShell: false
  allowHostFilesystem: false
```

For a supervised engineering session, enable only what is required, restart the service, then issue a short local lease.

Managed HTTP profile example:

```bash
node ~/.local/share/remote-workstation-mcp/current/scripts/grant-permission.mjs \
  --mode full_control \
  --ttl 30m \
  --client-id local-http \
  --reason "supervised engineering session"
```

Check:

```bash
node ~/.local/share/remote-workstation-mcp/current/scripts/grant-permission.mjs --status
```

Revoke immediately when finished:

```bash
node ~/.local/share/remote-workstation-mcp/current/scripts/grant-permission.mjs --revoke
```

The lease also expires automatically.

## 8. Updates

### Windows managed install

v0.7.9 defaults to stable automatic checks through the stable launcher. Start-at-logon invokes `Boot`; a GitHub Release check runs only when the previous check is at least 12 hours old. Update/network failure is non-fatal and the installed runtime still starts.

```powershell
$ctl = "$env:LOCALAPPDATA\RemoteWorkstationMCP\bin\rwmcp.ps1"
& $ctl -Action UpdateCheck
& $ctl -Action Update
& $ctl -Action AutoUpdateOn
& $ctl -Action AutoUpdateOff
```

Windows update state is stored at `%LOCALAPPDATA%\RemoteWorkstationMCP\update.json`. Candidate versions are installed in new slots. Startup health/tunnel readiness failure triggers automatic rollback and failed-release backoff.

### Linux managed install

Default scheduled mode remains `notify`.

```bash
cat ~/.config/remote-workstation-mcp/update.env
```

Manual check:

```bash
node ~/.local/share/remote-workstation-mcp/current/scripts/update-user.mjs --check
```

Manual update:

```bash
node ~/.local/share/remote-workstation-mcp/current/scripts/update-user.mjs
```

The Linux updater downloads official GitHub Release assets, verifies SHA-256, installs into a new version slot, restarts the service, checks health and rolls back on failure. It is upgrade-only: it will not silently downgrade to an older release.

Managed Linux installs use `auto_patch`: verified patch releases install automatically, while minor/major releases are detected but require explicit owner approval. Advanced modes remain available for compatibility: `off`, `notify`, `auto_patch`, or `auto`; `auto` is not the managed default.

## 9. Rollback

Rollback is the explicit downgrade mechanism:

```bash
bash ~/.local/share/remote-workstation-mcp/current/scripts/rollback-user.sh
```

Then verify:

```bash
curl -fsS http://127.0.0.1:8683/healthz
systemctl --user status remote-workstation-mcp.service
```

## 10. Uninstall

Safe default: disable/remove the user services but preserve local versions, config and audit data:

```bash
npm run uninstall:user
```

or:

```bash
bash ~/.local/share/remote-workstation-mcp/current/scripts/uninstall-user.sh
```

Destructive purge requires two explicit flags:

```bash
bash scripts/uninstall-user.sh --purge --yes
```

That permanently removes both the managed data directory and local configuration directory.

## 11. Common troubleshooting

### Policy file error

Run the doctor, then inspect logs:

```bash
npm run doctor
journalctl --user -u remote-workstation-mcp.service -n 100 --no-pager
```

Validate YAML indentation and ensure configured workspace directories exist.

### Program denied

The executable must be present in `process.allowExecutables`. Add only the exact executable needed, then restart the service.

### SSH denied

Check all of the following:

- host ID exists in `hosts.yaml`;
- requested program is in that host's `allowPrograms`;
- host key is known/accepted according to policy;
- `ssh-agent` or configured identity file works outside MCP;
- remote root/cwd is allowed.
- Windows OpenSSH targets set `remoteShell: windows-powershell`; POSIX/Linux targets keep the default `posix`.

### Full-control tool denied

Check:

1. local policy gate is true;
2. lease is active;
3. lease mode is `full_control`;
4. lease client ID matches the service/client profile;
5. service was restarted after policy changes.

### Service starts but client cannot connect

Confirm the client is using the correct transport. A cloud client cannot connect directly to workstation loopback. Use a supported secure outbound tunnel/connector.

## 12. Operational recommendations

- Keep the service account unprivileged.
- Keep full-control leases short.
- Never store passwords in MCP config.
- Use dedicated client profile IDs.
- Review `audit.jsonl` after elevated sessions.
- Keep production credentials outside authorized workspaces when possible.
- Use VM/container isolation for untrusted repositories or build scripts.
- Do not expose port 8683 directly to the Internet.
- Run the doctor after installation, updates, or configuration changes.


### Linux administrator requests under NoNewPrivs (2026-10-26)

`full_control` authorizes bounded RWMCP tools within the owner policy;
it **does not grant OS root**. Some restricted services/containers have
`NoNewPrivs: 1` in `/proc/self/status`, preventing `sudo` and `pkexec`
from gaining privilege even after owner approval. Linux typed TUI/Control
Center reboot and apt-install approval now checks the actual local process
flag **before approving or marking the request running**. When restricted,
it raises `LINUX_PRIVILEGE_NO_NEW_PRIVS`, keeps the exact request pending,
and does not invoke the privileged program.

For an approved system operation, use a separately owner-authorized
host-side administrator helper running outside the restricted RWMCP service.
Do **not** disable kernel restrictions, use privileged containers, cache
passwords, or silently bypass UAC/ChatGPT Allow. In tests, the
`privilegeStatusText` input simulates Linux kernel status so CI can verify
both sudo and pkexec guards on Windows without ever invoking root.

---

Historical Ubuntu maintenance-line evidence (October 2026). Version and platform-freeze statements below describe that older branch, not the cross-platform candidate; retain its tested recovery constraints.

## RWMCP Ubuntu maintenance track — 0.67.2-ubuntu.1

### Status and scope

This is an **Ubuntu candidate built from the v0.67.1 stable tag**, maintained separately from the Windows-led `main` branch. It is **not** a replacement for current Windows `0.68+` / `0.70-dev` features. Do not merge Windows-only PCB/EDA automation into this branch without Linux acceptance evidence.

Production intent: a predictable **Direct Node** on Ubuntu 24.04 LTS and Ubuntu 26.04 LTS for Git, SSH, ROS 2, camera and sensor integration, system inspection, read-only engineering diagnostics and owner-authorized typed workflows. KiCad may be used for diagnostics where installed; visual PCB CAD automation is **not a dependency or acceptance gate** for Ubuntu. A headless deployment is supported.

### Changes in this candidate

- Retains v0.67.1 per-context extension initialization so Media workflow contribution IDs are registered once, not once per HTTP request. Regression test simulates 50 server creations.
- Fixes `StartLimitIntervalSec` and `StartLimitBurst` placement in the user systemd unit: both belong under `[Unit]`.
- Makes `doctor-user.mjs` aware of managed user-local `~/.local/bin` tooling and systemd's user bus when launched over SSH/MCP.
- Allows `direct-node-status-linux.sh` to query readiness via `wget` when `curl` is missing.
- Allows `rollback-user.sh` to check health via Node's native `fetch`, removing an unnecessary `curl` runtime dependency, and reconstructs the SSH user bus.
- Preserves the existing MCP tool schema (Action Schema 51) and Engineering API 5, with no new scopes or bypasses.

### Rollout / safety gates

1. Back up `~/.config/remote-workstation-mcp`, existing systemd user unit files and symlink targets (`current`, `previous`). Do not copy API keys or bearer tokens into reports.
2. Verify `node >=22`, local `npm`, `tar`, a working existing tunnel, and no active production work sessions. Do not reinstall or rotate the tunnel during an upgrade.
3. Use `RWMCP_UPDATE_MODE=notify` (not `auto_patch` or `auto`) on Ubuntu, since upstream Windows releases can exceed the Ubuntu maintenance baseline.
4. Run `npm run typecheck`, targeted Ubuntu regression, `npm test`, `npm run build`, then in a separate staging directory the packaged runtime smoke test.
5. Deploy to **one canary Direct Node**; assert `/healthz` and tunnel `/readyz`, run repeated authenticated MCP `initialize`, `tools/list` and `tools/call`, and verify `chatgpt_web_status`, `workspace_list` and read-only `system_info` via its actual ChatGPT app.
6. Require explicit owner confirmation before rolling out to a second production node with active video/camera services. An RWMCP service restart must not restart unrelated camera/ROS 2 workloads.
7. Roll back by restoring `current` to its saved path and restarting only `remote-workstation-mcp-openai.service`; verify the old version remains healthy. Keep `previous` intact.

### Compatibility

| Ubuntu baseline | Role | Minimum acceptance |
| --- | --- | --- |
| Ubuntu 24.04 LTS | SSD/headless or desktop control node | SSH recovery, systemd user service, MCP/tunnel, registry lifecycle |
| Ubuntu 26.04 LTS | Vision/video and robotics PC | Above plus camera/ROS 2 services remain intact across MCP-only restart |

**Non-goals:** Windows COM automation, Keil, AutoCAD, TIA Portal, PCB autorouting/interactive CAD, Windows recovery plane and automatic upgrade to newer Windows-only stable releases.

### Development note

The upstream platform support policy currently freezes Ubuntu. This branch explicitly overrides that policy **only for the separate Linux maintenance line**; the Windows release train and Windows code remain unchanged. Publish Ubuntu-specific release artifacts and verification evidence separately; never overwrite a canonical Windows release tag.


### Owner-local health watchdog (SSD + Vision)

Install from the source checkout with `bash scripts/install-ubuntu-watchdog.sh`. It deploys only a Python standard-library script and **two user systemd units** (`rwmcp-ubuntu-watchdog.service` and `rwmcp-ubuntu-watchdog.timer`); it never restarts an unrelated camera, ROS 2, rendering or project service. A new owner-local monitor runs every **two minutes** with bounded loopback HTTP checks of `/healthz`, the current runtime version and the tunnel client's `/readyz`. Its JSON state file lives at `~/.local/state/remote-workstation-mcp/ubuntu-watchdog.json`, mode 0600.

When there are **three consecutive failed checks**, automatic repair is limited to restarting **only** `remote-workstation-mcp-openai.service`. A 30-minute cooldown and maximum three restarts in a rolling 24-hour period prevent crash loops. Active Work Session interlock processes or malformed/unreadable interlock records block recovery (fail closed). The script never reads tunnel API keys, never opens internet addresses from the health URL and never enables broader access.

Pause automatic repair by creating the owner hold file with `touch ~/.config/remote-workstation-mcp/ubuntu-watchdog.hold`; health checks and journal reports continue. Remove it with `rm ~/.config/remote-workstation-mcp/ubuntu-watchdog.hold` to resume. For manual diagnosis run `python3 ~/.local/libexec/rwmcp/rwmcp-ubuntu-watchdog.py --check`, `systemctl --user list-timers rwmcp-ubuntu-watchdog.timer` and `journalctl --user -u rwmcp-ubuntu-watchdog.service -n 40`.

**Reboot persistence:** the user service needs a running systemd user manager. Both observed nodes currently report `Linger=no`: automatic launch at boot *before interactive login* is **not yet certified**. Enabling linger requires authorized local admin action (`sudo loginctl enable-linger <local-user>`); the RWMCP Full Control policy does not grant sudo. A real reboot smoke test is required before declaring unattended cold-boot support.

Linux runtime update policy is `RWMCP_UPDATE_MODE=notify`. Do not silently install Windows-only upstream releases. Keep one tested rollback slot in `previous` and independent signed/source evidence for any future Ubuntu package.

## Cross-platform candidate packaging and lifecycle (2026-12-15)

Use `node scripts/pack-release.mjs <existing-output-directory>` for new release
candidates. It runs existing prepack gates, stages an archive in a temporary
directory, embeds the exact source package-lock.json as npm-shrinkwrap.json,
checks the packaged file inventory and lock contents, and refuses overwrite.
New installers and packed smokes use npm ci --omit=dev --ignore-scripts. Historical
immutable packages without a lock retain the previous npm install fallback.
Identical dependency locks are not a promise of identical archive bytes across
operating systems. Qualify the actual canonical release artifact on each target.

Linux: extract the package into a disposable directory, set explicit isolated
RWMCP_HOME and RWMCP_CONFIG_HOME, then run scripts/install-user.sh --stage-only.
This stages a new version without current/previous pointer changes or systemd
registration. Existing version slots are not deleted or overwritten. An
explicit install of a newer version on an existing node stages the package and
uses the shared lifecycle transaction; existing service configuration is retained.

Install, update, rollback and the Ubuntu watchdog share a .lifecycle-lock
directory in RWMCP_HOME. Before switching, validate the target CLI, current
health and Work Session interlocks; record the old/current/previous targets in
switch.json. Explicit rollback may recover an unhealthy current. A failed
activation restores both original pointers, restarts the original service and
checks its exact version. On unverified recovery or abrupt process termination
the lock/journal remains for owner inspection. Do not automatically remove a
retained lock, guess its age, replay operations or assume service health. The
cooperative lock does not coordinate older scripts or arbitrary owner shell.
Managed service/tunnel restart on a real node requires independent acceptance.

On Windows, installer version-pointer switching validates direct retained slots,
manifest and executable version, checks the existing Work Session interlock,
records original pointer values in .version-pointer-switch/journal.json and
uses unique atomic pointer replacements. Existing mismatched slots fail closed.
The direct installer -Rollback operation changes pointers and stable launcher
only; the managed launcher owns stop/start, recovery supervision and tunnel
acceptance. A failed pointer restoration retains its journal. Do not bypass the
managed controller or remove a retained transaction lock without inspection.

Disposable acceptance commands:

- Linux: node scripts/smoke-linux-version-switch.mjs <installed-baseline-slot> <staged-candidate-slot>
- Windows: scripts/smoke-windows-version-pointers.ps1 -BaselineSlot <baseline> -CandidateSlot <candidate>

Both copy only package/runtime files into temporary roots. Linux exercises
actual separate HTTP MCP processes, version activation, reverse rollback and
injected candidate launch failure with real recovery health. Windows exercises
real installer pointer/launcher rollback, exact CLI identity, reverse rollback,
missing previous, foreign path, active interlock and existing pointer lock.
Neither invokes production systemd or managed Windows service restart.
