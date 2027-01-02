# Berry Bot Runtime on Windows (`2.2-W2-06`)

Windows uses the same disk A/B slot layout as macOS/Linux, with a few
platform-specific differences (implemented by `berry-runner::platform` and the
`cfg(windows)` branch of `berry-shim`):

```text
%LOCALAPPDATA%\Berry\                 # data/config root (override: BERRY_RUNTIME_STATE_DIR / BERRY_RUNNER_STATE_DIR)
├── runtime.env                       # KEY=VALUE runtime settings (0600-equivalent: per-user profile ACL)
└── runtime\
    ├── slots\
    │   ├── slot-a\
    │   │   ├── berry-bot.exe          # single unified executable for this slot
    │   │   ├── berry.exe              # hard link (or copy) alias -> CLI argv0 routing
    │   │   └── manifest.json
    │   └── slot-b\                    # inactive slot: OTA installs here, never over the running .exe
    │       ├── berry-bot.exe
    │       ├── berry.exe
    │       └── manifest.json
    ├── current                        # pointer file containing `slots/slot-a` (atomic rename switch)
    ├── slot-state.json                # authoritative active/candidate/confirmed state
    ├── pending-replace\               # deferred in-place swaps (legacy single-slot OTA fallback)
    ├── shim control                   # \\.\pipe\berry-shim-<fnv64(root)>
    ├── shared\
    └── run\gen-<N>\                   # per-generation spool / gateway.port
```

## Why running `.exe` locks do not break OTA

- **A/B slots (default)**: `berry-bot runtime` writes the new build into the
  *inactive* slot (`slot-b` while `slot-a` runs), so the running executable is
  never overwritten. `berry-shim` starts the candidate from that slot and the
  hub cuts over; the old generation keeps running from its own slot until it
  drains. This eliminates the Windows "cannot replace a mapped `.exe`" error
  by design.
- **Legacy in-place mode** (single binary without A/B slots): Windows refuses
  to overwrite a running `.exe`, but allows **renaming** it. `upgrade.rs` first
  tries a normal replace; when that fails with a sharing/access error
  (Windows error 5/32/33) it renames the old executable to
  `berry-bot.exe.old-<stamp>` and moves the staged build into place. If the
  target still cannot be moved, the staged build is copied into
  `runtime\pending-replace\` with a marker and drained at the next startup
  (with `MoveFileExW(..., MOVEFILE_DELAY_UNTIL_REBOOT)` fallback).
- **`current` pointer**: Windows does not require symlink privileges for the
  runtime to work; `current` is an atomically replaced pointer file containing
  `slots/slot-a` or `slots/slot-b`. A directory junction (`mklink /J current
  slots\slot-a`) may point at the same target for external PATH tooling.

## Install and service / autostart

Ship `berry-bot.exe` and `berry-shim.exe` from `rust-release` (or `cargo build
--release -p berry-bot -p berry-shim` on Windows). Then, from an elevated
PowerShell prompt:

```powershell
# 1) Seed slot-a under %LOCALAPPDATA%\Berry\runtime and register the Windows
#    service `BerryBotRuntime` (sc.exe create, restart-on-failure, service env
#    loaded from runtime.env when present).
powershell -ExecutionPolicy Bypass -File rust\deploy\windows\install-runtime-ab.ps1 `
  -BotBin C:\path\to\berry-bot.exe `
  -ShimBin C:\path\to\berry-shim.exe `
  -RegisterService

# 2) Toggle/remove the service later
powershell -ExecutionPolicy Bypass -File rust\deploy\windows\install-runtime-ab.ps1 -UnregisterService
```

The script **stops the service before touching slot binaries** and, if a
target binary is still locked, renames the running `.exe` aside (`.old-<ts>`)
before copying the new one. Service configuration is written once and does
not change across OTA upgrades — `berry-shim.exe` stays the stable supervisor.

Autostart alternatives (no admin service):

- **Startup folder**: put a shortcut to `run-runtime.ps1` in
  `shell:startup` (`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup`).
  It loads `%LOCALAPPDATA%\Berry\runtime.env` and runs `berry-shim.exe run
  --root %LOCALAPPDATA%\Berry\runtime`.
- **Task Scheduler**: create a task "At log on" with
  `powershell -ExecutionPolicy Bypass -File ...\run-runtime.ps1`.

`runtime.env` contains connection/credential settings (`BERRY_HUB_URL`,
`BERRY_RUNTIME_TOKEN`, optional `BERRY_RUNTIME_ROOT`,
`BERRY_WINDOWS_AUTHENTICODE`); keep it per-user ACL-restricted and never in
the repository. The legacy `%USERPROFILE%\.berry` directory is still accepted
when it is the only one present.

## Control channel and identity

- `berry-shim` listens on named pipe `\\.\pipe\berry-shim-<fnv64(root)>`
  (Unix uses `<runtime_root>/shim.sock` or a short `/tmp/berry-shim-*.sock`
  hash for long roots). `BERRY_RUNTIME_SHIM_SOCK` / `BERRY_RUNNER_SHIM_SOCK`
  carries the endpoint to runner children.
- `berry-bot.exe` and `berry.exe` argv0 aliases strip the `.exe` suffix, so
  `berry-runner.exe`, `berry-hub.exe` and `berry-importer.exe` route to the
  same roles as on Unix.
- Config resolution on Windows: `%LOCALAPPDATA%\Berry` → `%APPDATA%\Berry` →
  `%USERPROFILE%\.berry`; explicit `BERRY_RUNTIME_ROOT` /
  `BERRY_RUNTIME_STATE_DIR` / `BERRY_RUNNER_STATE_DIR` win.

## Authenticode / signing policy

- OTA authenticity is always enforced by the Ed25519 signed
  `X-Berry-Ota-Manifest` + SHA-256 checks (same as macOS/Linux).
- Windows additionally supports Authenticode verification of the PE binary:
  `BERRY_WINDOWS_AUTHENTICODE=off|warn|require` (default `warn`: log but
  install; `require`: reject unsigned/invalid builds; `off`: skip).
- Sign release binaries with `sign-windows.ps1` (requires a code-signing cert
  installed in the current user or machine store, or `signtool.exe` + PFX
  thumbprint). Without a certificate the script skips signing by default so
  local/dev builds keep working; production releases should set
  `BERRY_WINDOWS_AUTHENTICODE=require` on machines.
- macOS `codesign` verification is only invoked on macOS
  (`verify_platform_codesign`); Windows never calls `codesign`.

```powershell
# Sign (or skip cleanly when no certificate thumbprint is configured):
powershell -ExecutionPolicy Bypass -File rust\deploy\windows\sign-windows.ps1 `
  -Binary C:\path\to\berry-bot.exe `
  -CertThumbprint $env:BERRY_WINDOWS_SIGN_CERT_THUMBPRINT
```

## Tool transport, process tree, health and UAC guidance (`2.2-W2-06`)

- **Named Pipe `ToolTransport`**: each turn exposes `BERRY_TOOL_SOCK` as
  `\\.\pipe\berry-tool-gen-<N>-<tag>` (generation-scoped in A/B mode; plain
  `\\.\pipe\berry-tool-<tag>` otherwise). The wire protocol is the Unix
  socket protocol byte-for-byte — one JSON-line request in, one JSON-line
  `{httpStatus, body}` response out — and shares the same dispatcher. The
  `berry` CLI connects to the pipe when `BERRY_TOOL_SOCK` is set (briefly
  retrying `ERROR_PIPE_BUSY`), and `berry.exe` in the per-turn CLI directory
  is a hard link (or copy) of the running slot executable.
- **Job Object child-tree kill**: every adapter child spawned by
  `process::spawn_in_process_group` is assigned to its own Job Object with
  `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. `kill_process_group` /
  `kill_child_tree` call `TerminateJobObject`, so grandchildren (shells,
  `cargo`, MCP servers) die with the agent even if the runner crashes.
  Orphan records use the process creation FILETIME as the start marker
  (`win-<100ns>`) instead of `ps -o lstart=`, and `OpenProcess` /
  `GetExitCodeProcess` for liveness.
- **`host_health`**: `GetSystemTimes` (CPU percent, plus `load1` estimated as
  busy CPU seconds / wall seconds since `load5`/`load15` do not exist on
  Windows), `GlobalMemoryStatusEx` (RAM), `GetDiskFreeSpaceExW` (disk on the
  runtime anchor volume, default `C:\`), and `GetTickCount64` (uptime). The
  JSON shape is identical to Unix (`cpuPercent`, `memoryPercent`,
  `diskUsedBytes`, `load1`, null `load5`/`load15`).
- **`permission_denied` / UAC guidance**: runner `permission_denied` errors
  carry `detail = {path, osCode, guidance, requiresElevation}`; the hub
  forwards those fields in the REST error body (`error.*` and top level).
  Windows errors map to `ERROR_ACCESS_DENIED` / `ERROR_PRIVILEGE_NOT_HELD` /
  `ERROR_ELEVATION_REQUIRED` with `guidance: "windows_uac"` and
  `requiresElevation: true`; macOS/Linux keep their own guidance kinds and
  credential paths report `protected_credential_path`. Web, Android and iOS
  clients render the OS-specific guidance (path, OS code, elevation hint,
  Linux read-only diagnostic) and never run remote elevation commands.
