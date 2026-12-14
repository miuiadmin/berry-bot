---
description: "Install Berry Bot, start a hub with the built-in relay, and control your first coding agent session from your phone in a few minutes."
---

# Quick Start

<Steps>

## Install Berry Bot

```bash
npm install -g @berry/cli --registry=https://registry.npmjs.org
```

Other install options (npx, prebuilt binary, source): [Installation](./installation.md#install-the-cli)

## Start the hub

```bash
berry-bot hub
```

On first run, Berry Bot prints an access token and saves it to `~/.berry-bot/settings.json`. The terminal displays a web URL and two QR codes for web access and native app pairing.

Details and local-only mode: [Hub setup](./installation.md#hub-setup)

## Start a coding session

```bash
berry-bot
```

Choose an installed agent from the picker. Its session appears in connected web and native clients.
To start one directly, use `berry-bot claude`, `berry-bot codex`, or another
[supported agent command](./agents.md). Scripts must specify the agent explicitly.

## Open the UI

- **Web / PWA (free):** open the web URL shown in the terminal, or scan the web QR code. Enter your access token if prompted. After that first sign-in you can add a passkey in Settings and use it instead of the token ([Authentication](./authentication.md)).
- **Native iOS / Android:** build the [native app](./native-apps.md), then scan the companion QR or enter the HTTPS hub URL and access token. See [Native apps](./native-apps.md) for pairing.

</Steps>

## Next steps

- [Seamless Handoff](./how-it-works.md#seamless-handoff) - Switch between terminal and phone seamlessly
- [Hub setup](./installation.md#hub-setup) - Access Berry Bot from anywhere
- [Notifications](./notifications.md) - Native app, Web Push, Telegram and ServerChan notifications
- [Deployment](./deployment.md) - Run Berry Bot as a persistent background service
- [Native apps](./native-apps.md) - Build, pair and use the iOS / Android clients
- [Install the PWA](./pwa.md) - Add the web app to your home screen
