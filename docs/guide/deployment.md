---
description: "Run the Berry Bot hub and runner as persistent background services and expose the hub through the relay, a tunnel or a reverse proxy."
---

# Deployment

Run the hub and runner as persistent background services, and configure remote access tunnels.

[Native iOS / Android apps](./native-apps.md#pair-with-your-hub) connect to the
same hub as the web app. Provide an HTTPS hub origin for pairing; Android
rejects cleartext URLs. The push relay used for native notifications is a
separate service from the network tunnels described here.

## Relay tunnel details

The WireGuard tunnel was removed in 0.1.7: a hub is reached at the address it listens on, or through your own reverse proxy.

## Self-hosted tunnels

If you prefer not to use the public relay (e.g., for lower latency or self-managed infrastructure), you can use these alternatives:

<details>
<summary>Cloudflare Tunnel</summary>

https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/

> **Note:** Cloudflare Quick Tunnels (TryCloudflare) are not supported because they [do not support SSE](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/), which Berry Bot uses for real-time updates. Use a Named Tunnel instead.

**Named tunnel setup:**

```bash
# Install cloudflared: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/

# Create and configure a named tunnel
cloudflared tunnel create berry-bot
cloudflared tunnel route dns berry-bot hub.example.com

# Run the tunnel
cloudflared tunnel --protocol http2 run berry-bot
```

> **Tip:** Use `--protocol http2` instead of QUIC (the default) to avoid potential timeout issues with long-lived connections.

</details>

<details>
<summary>Tailscale</summary>

https://tailscale.com/download

```bash
sudo tailscale up
```

The default hub listens only on loopback. For browser access directly via
your Tailscale IP, start it with:

```bash
BERRY_LISTEN_HOST=0.0.0.0 berry-bot hub
```

Restrict inbound access to the trusted network with your firewall, then open:

```
http://100.x.x.x:3006
```

For native apps and HTTPS-only browser features, use an HTTPS endpoint
(for example, Tailscale Serve forwarding to the loopback hub) instead.
</details>

<details>
<summary>Public IP / Reverse Proxy</summary>

Keep the hub on its default `127.0.0.1:3006` and put an HTTPS reverse proxy
(Nginx, Caddy, etc.) in front of it. A public IP alone does not make the
loopback listener remotely accessible. Set `BERRY_LISTEN_HOST` only when you
need another bind address, and restrict direct access with your firewall.

Set `BERRY_PUBLIC_URL` to the proxy's HTTPS origin (for example
`https://hub.example.com`, without a path). Passkeys, the Telegram Mini App
and the default CORS origin depend on it; see
[Authentication](./authentication.md#passkeys). Proxy the hub at the root of
that origin, not under a path prefix, and keep long-lived SSE and WebSocket
connections open (no response buffering).

**Self-signed certificates (HTTPS)**

If `BERRY_API_URL` is set to an `https://...` URL with a self-signed (or otherwise untrusted) certificate, the CLI may fail with:

```
Error: self signed certificate
```

Recommended fixes (in order):

1. Use a publicly trusted certificate (e.g., Let's Encrypt)
2. Trust your private CA (recommended for private networks)
3. Dev-only workaround: disable TLS verification (insecure)

```bash
# Preferred: trust your own CA
export NODE_EXTRA_CA_CERTS="/path/to/your-ca.pem"

# Dev-only workaround: disable TLS verification (INSECURE)
export NODE_TLS_REJECT_UNAUTHORIZED=0
```

If you use the dev-only workaround, assume MITM risk; do not use on public networks.

</details>

## Background service deployment

Keep Berry Bot running persistently so it survives terminal closes, system restarts, and continues running in the background.

<details>
<summary>Quick: nohup</summary>

Simple one-liner for quick background runs:

```bash
# Hub
mkdir -p ~/.berry-bot/logs
nohup berry-bot hub > ~/.berry-bot/logs/hub.log 2>&1 &

# Runner
nohup berry-bot runner start-sync > ~/.berry-bot/logs/runner.log 2>&1 &
```

View logs:

```bash
tail -f ~/.berry-bot/logs/hub.log
tail -f ~/.berry-bot/logs/runner.log
```

Stop processes:

```bash
pkill -f "berry-bot hub"
pkill -f "berry-bot runner"
```
</details>

<details>
<summary>pm2 (recommended for Node.js users)</summary>

pm2 provides process management with auto-restart on crashes and system reboot.

```bash
# Install pm2
npm install -g pm2

# Start hub and runner
pm2 start "berry-bot hub" --name berry-hub
# BERRY_RUNNER_SUPERVISED=1 lets the web Restart button stop the runner knowing
# pm2 will cold-start it again (unsupervised stop would leave the host offline).
BERRY_RUNNER_SUPERVISED=1 pm2 start "berry-bot runner start-sync" --name berry-runner

# View status and logs
pm2 status
pm2 logs berry-hub
pm2 logs berry-runner

# Auto-restart on system reboot
pm2 startup    # Follow the printed instructions
pm2 save       # Save current process list
```
</details>

<details>
<summary>macOS: launchd</summary>

Create plist files for automatic startup on macOS.

**Hub** (`~/Library/LaunchAgents/com.berry.hub.plist`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.berry.hub</string>
    <key>ProgramArguments</key>
    <array>
        <string>/usr/local/bin/berry-bot</string>
        <string>hub</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/Users/YOUR_USERNAME/.berry-bot/logs/hub.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/YOUR_USERNAME/.berry-bot/logs/hub.log</string>
</dict>
</plist>
```

**Runner** (`~/Library/LaunchAgents/com.berry.bot.runner.plist`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.berry.bot.runner</string>
    <key>ProgramArguments</key>
    <array>
        <string>/usr/local/bin/berry-bot</string>
        <string>runner</string>
        <string>start-sync</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>BERRY_RUNNER_SUPERVISED</key>
        <string>1</string>
    </dict>
    <key>SoftResourceLimits</key>
    <dict>
        <key>NumberOfFiles</key>
        <integer>65536</integer>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/Users/YOUR_USERNAME/.berry-bot/logs/runner.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/YOUR_USERNAME/.berry-bot/logs/runner.log</string>
</dict>
</plist>
```

Load/unload services:

```bash
# Load (start)
launchctl load ~/Library/LaunchAgents/com.berry.hub.plist
launchctl load ~/Library/LaunchAgents/com.berry.bot.runner.plist

# Unload (stop)
launchctl unload ~/Library/LaunchAgents/com.berry.hub.plist
launchctl unload ~/Library/LaunchAgents/com.berry.bot.runner.plist
```

> **macOS sleep note:** macOS may suspend background processes when the display sleeps. Use `caffeinate` to prevent this:
> ```bash
> caffeinate -dimsu berry-bot hub
> ```
> Or run `caffeinate -dimsu` in a separate terminal while Berry Bot is running.
</details>

<details>
<summary>Linux: systemd</summary>

Create user-level systemd services for automatic startup.

**Hub** (`~/.config/systemd/user/berry-hub.service`):

```ini
[Unit]
Description=Berry Bot Hub
After=network.target

[Service]
Type=simple
ExecStart=/usr/local/bin/berry-bot hub
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

**Runner** (`~/.config/systemd/user/berry-runner.service`):

```ini
[Unit]
Description=Berry Bot Runner
After=network.target berry-hub.service

[Service]
Type=simple
KillMode=process
# Advertise supervisedRestart so the web UI Restart button may stop-runner
# knowing systemd will cold-start the unit again.
Environment=BERRY_RUNNER_SUPERVISED=1
ExecStart=/usr/local/bin/berry-bot runner start-sync
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

> **Why `KillMode=process`?** Agent sessions are detached from the runner. The default `KillMode=control-group` would terminate them when the runner service stops; `KillMode=process` preserves them during runner restarts and upgrades. It does not keep processes running through an operating-system shutdown or sleep.

Enable and start:

```bash
# Reload systemd
systemctl --user daemon-reload

# Enable (auto-start on login)
systemctl --user enable berry-hub
systemctl --user enable berry-runner

# Start now
systemctl --user start berry-hub
systemctl --user start berry-runner

# View status/logs
systemctl --user status berry-hub
journalctl --user -u berry-hub -f
```

> **Persist after logout:** To keep services running even when not logged in:
> ```bash
> loginctl enable-linger $USER
> ```
</details>
