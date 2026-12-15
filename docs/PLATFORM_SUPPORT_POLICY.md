# RWMCP Platform Support Policy — Windows and Ubuntu

Effective: 2026-12-15. The owner's Cross-Platform Evolution goal supersedes the 2026-10-11 Ubuntu development freeze. Windows and Ubuntu share one actively developed Core and platform-specific adapters. This authorizes development and staging, not unqualified release or automatic production deployment.

## 1. Target-platform matrix

| Platform | Development status | Deployment gate |
|---|---|---|
| Windows engineering workstations | Active | Preserve Windows capabilities; full regression, package and rollback evidence |
| Ubuntu Personal PC | Active target; currently unreachable | Verify identity, installed version, health and resources before staging |
| Ubuntu Vision PC | Active target | Dedicated staging, Linux regression, package and rollback evidence |
| External SSD Ubuntu PC | Active target | Dedicated staging, storage and health preflight, Linux regression and rollback evidence |
| Other Linux distributions | Not qualified | No compatibility claim without explicit acceptance |

Platform-specific tools remain capability-discovered. Windows-only integrations do not become Linux capabilities merely by sharing a codebase. Offline nodes are not automatically woken or rebooted.

## 2. Immutable historical baseline

The canonical v0.66.0 release remains available unchanged:
https://github.com/Tunglam0605/remote-workstation-mcp/releases/tag/v0.66.0

For an explicitly requested historical installation, inspect and verify the exact release assets and pin its installer:

    curl -fsSL -o install-linux-v0.66.0.sh https://github.com/Tunglam0605/remote-workstation-mcp/releases/download/v0.66.0/install-linux.sh
    RWMCP_VERSION=0.66.0 bash ./install-linux-v0.66.0.sh

Do not execute by default. Historical versions do not establish the currently installed version or an ongoing security-maintenance guarantee.

## 3. CI and release policy

- PR/main CI validates Windows and Ubuntu: dependency audit, SBOM, TypeScript, architecture, security, regression and Direct Goal acceptance.
- Preserve Windows packed-runtime, PowerShell, ConPTY and recovery validation; qualify Linux compiler and platform lifecycle separately.
- The existing canonical publisher remains Windows-only until Linux package installation, recovery and rollback are qualified and the publication workflow is deliberately updated. Do not advertise a dual-platform release before those gates pass.
- Existing release tags and assets are immutable. New artifacts require versioned manifests, SHA-256 verification, source/security review and platform acceptance.
- CI does not automatically deploy owner workstations.

## 4. Deployment policy

Inventory each node and its installed capabilities first. Use isolated staging and retain the previous runtime and compatible state. Confirm idle resources and owner authorization, then switch and verify nodes sequentially: Windows, SSD, Personal PC, Vision PC. Stop on regression or unavailable prerequisites; restore the last qualified version if necessary. Never modify unrelated production projects, global toolchains or permission policy as a workaround.

## 5. Engineering focus

Shared Core: Direct Goal, Work Sessions, typed tools, policy and audit, capability discovery, orchestration, multi-node coordination, state and evidence. Platform adapters: filesystem/process behavior, terminal, toolchains, service lifecycle, recovery, device access and Control Center. Optional AI workers remain supported but are not required by Direct Goal. No background ChatGPT model invocation is promised.

This policy preserves the existing security boundaries, hardware interlocks and public tool contracts. Release qualification is separate from source-level test success.
