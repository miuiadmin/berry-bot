# Install Berry Bot

Use the [Berry Bot releases](https://github.com/miuiadmin/berry-bot/releases) for a self-hosted Hub, its embedded Web/PWA, a Runner, or the native Android client. The workbench executable is `berry-bot`; `berry` is a separate agent. The prebuilt distribution does not include the optional public-relay tunnel.

## Existing installations

The new executable and release assets use the `berry-bot` prefix. Install a release containing these assets before switching a service; the installer is for new Runners, not an in-place migration of a supervised service. Keep the previous binary, configuration, signing identity and a database backup for rollback.

- `BERRY_HOME` takes precedence over the previous home setting. The default is `~/.berry-bot`; when only the previous data directory exists, it is reused. If both exist, explicitly select the intended data directory before starting either process. Do not copy a live SQLite database or start two Hubs on the same data.
- Set `DB_PATH` to pin a database. New deployments use `berry.db`; the previous filename is reused when it is the only database in that directory.
- Update service executables, environment files and supervisor paths together. For an existing systemd installation, specify the actual `--service`, `--bin` and `--data-dir` to `deploy/scripts/swap-hub.sh` and review its `--dry-run` output before changing anything. New installs use `berry-hub` as the unit name. Do not install a second guard over an existing one.
- The new pairing URI is `berrybot://bind`. Existing credentials, storage keys, signed application identities, and API v1 wire values remain separate from the display brand. Use manual pairing on a previous client that does not handle the new URI.

## One-click install (macOS / Linux)

```bash
curl -fsSL https://raw.githubusercontent.com/miuiadmin/berry-bot/main/install.sh | bash
```

The installer will:
1. Download the latest stripped binary for your platform.
2. macOS: ad-hoc codesign + clear quarantine + make executable.
3. Install to `/usr/local/bin/berry-bot` (or `~/.local/bin`).
4. **Prompt you** for your Berry Bot Hub URL and CLI API token (token input is hidden —
   no secrets are baked into this repo or the binary).
5. Write the env to your shell rc + `~/.berry-bot-guard/env.sh`.
6. Start the runner and (on macOS) install a launchd guard that keeps it alive and
   re-registers it if the hub restarts.

You need your **hub URL** and **CLI API token** ready — get them from whoever runs
your Berry Bot Hub (the token is shown once when the hub is deployed).

### Non-interactive (pre-seed)

```bash
export BERRY_API_URL=https://hub.example.com CLI_API_TOKEN=xxxx
curl -fsSL https://raw.githubusercontent.com/miuiadmin/berry-bot/main/install.sh | bash
```

---

## Build and verification

See [the release guide](docs/RELEASE.md) and [versioning](docs/VERSIONING.md). The native APK is distributed independently of the embedded Web assets. Verify each downloaded artifact against `checksums.sha256` before use. The CLI reports its application and API versions via `berry-bot --version`.

## License

Berry Bot is distributed under [AGPL-3.0](LICENSE) and derives from [tiann/hapi](https://github.com/tiann/hapi). See [upstream attribution](docs/UPSTREAM.md).
