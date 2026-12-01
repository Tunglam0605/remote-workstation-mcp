# Cross-node engineering: project bundle and remote build

A source project remains on its owner node. A build node gets a new disposable workspace directory, never a writable mirror of the original. The existing bilateral Data Plane is used unchanged; no new listener, server, credentials, transport or grant authority is introduced.

## Workflow contract

All file paths below are relative to the selected workspace root. Create the handoff and build-parent directories in the approved workspaces before starting.

1. Source: run `platform.project_bundle_pack` with `projectPath: "my-stm32"` and `parameters: {"file":"handoff/outbox/job-001.zip"}`. Output `bundle` contains file, size, SHA-256, entry count and expanded bytes. The output must be outside the source folder, and cannot overwrite an existing file.
2. Source: run `platform.transfer_prepare` for the ZIP and verify the returned manifest matches step 1.
3. Destination: use `platform.transfer_receive_offer` with the exact size/SHA, approved directional grant, source path and destination base. Source uses `platform.transfer_push` with returned ephemeral ticket and endpoints. Prefer reachable LAN or Tailscale; use bounded relay only on network failure and only if explicitly allowed by both local grants. See DATA_PLANE.md for full authorization parameters.
4. Destination: use `platform.project_bundle_unpack` with `projectPath: "build-jobs"` and parameters `file: "handoff/inbox/.rwmcp/transfers/verified/<sha>-job-001.zip"`, `destinationFileName: "job-001"`, `expectedSha256` and `expectedSize` from step 1. Use the actual receipt path, not the example. The new directory must not exist.
5. Destination: inspect `build-jobs/job-001` via `engineering_project_inspect`. Execute `firmware.build` with the discovered Keil target, explicitly overriding `keilProject` and `keilTarget` as needed. Never flash a target. Check the structured build result, exit status, errors and generated artifacts.
6. Destination: hash the new BIN/HEX/AXF/MAP/log files and transfer only selected outputs back via the reverse owner grant. Store them in an isolated receipt directory. Attach the source ZIP SHA, exact Keil target, toolchain and build result to the job record. Do not replace source files or push Git.

## Constraints

The project bundle currently limits uncompressed input/output to 64 MiB, archive to 72 MiB and regular files to 10,000. Direct transfer retains its 512 MiB platform limit; relay retains its 32 MiB limit. This first implementation buffers a bounded snapshot and uses ZIP compression level 1. It is not delta sync or a transactional filesystem snapshot: stop edits during packaging. Symlinks and special files are rejected; empty directories and POSIX execution bits are not preserved. Excluded: .git, .rwmcp, __pycache__, *.uvguix.*. Other files (including prebuilt libraries) are retained; review source for private or machine-specific files before transfer. Projects depending on excluded metadata, external SDK packs, absolute paths, or missing licenses need explicit build-node setup. The unpack workflow validates size, full SHA, portable paths, duplicates, case collisions and expanded size before reserving a fresh directory. Failed extraction cleans its newly reserved directory. There is no automatic multi-node orchestration or UI in this increment: the MCP client sequences existing typed workflows.

Both nodes must independently approve exact directional grants for the ZIP and chosen artifact file types and paths. A successful transfer does not grant command or flash authority. Keep private LAN direct HTTP on trusted networks or use an encrypted VPN; never expose it publicly.
