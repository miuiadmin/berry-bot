---
description: "Native Berry Bot apps for iOS, Android and macOS (Mac Catalyst): pairing with your hub, passkey sign-in, notifications and settings."
---

# Native apps (iOS / Android)

Berry Bot offers native iOS and Android apps for controlling sessions on a hub
you run. Agents execute on your CLI/Runner machines; the hub stores the session
history. The apps connect directly to that hub and share the same conversations
as the [Web/PWA](./pwa.md).

The [Web/PWA](./pwa.md) is free, works in
any phone browser and still covers some features on iOS; see
[Features available through the web](#features-available-through-the-web).

## Install

| Platform | Device requirement | Build instructions |
|---|---|---|
| iOS / iPadOS | iOS 17 or newer | [iOS](https://github.com/miuiadmin/berry-bot/blob/main/ios/README.md) |
| macOS | macOS 14 or newer, Apple silicon (Mac Catalyst) | [iOS](https://github.com/miuiadmin/berry-bot/blob/main/ios/README.md) |
| Android | Android 8.0 (API 26) or newer | [Android](https://github.com/miuiadmin/berry-bot/blob/main/android/README.md) |

The upstream project sells its own native apps through the [App Store](https://apps.apple.com/app/id6805699104) and [Google Play](https://play.google.com/store/apps/details?id=run.hapi.companion). These are not Berry Bot builds. Upstream store builds include native push through the encrypted push relay; no Firebase
or Apple developer setup is needed on your hub. See [Notifications](#notifications).

### Build from source (developers)

The app source is in the repository. Development builds follow the
[iOS README](https://github.com/miuiadmin/berry-bot/blob/main/ios/README.md) (Xcode 27.1
or newer, shared `Berry` scheme; device builds require signing) or the
[Android README](https://github.com/miuiadmin/berry-bot/blob/main/android/README.md)
(JDK 17+, Android SDK, Gradle wrapper). Self-built apps need their own push
configuration; see [Notifications](#notifications).

## Pair with your hub

1. Start your hub, or use an existing HTTPS hub endpoint:

   ```bash
   berry-bot hub
   ```

2. Open the native app and choose a pairing method:

   - **Scan QR:** use the in-app scanner with either QR code printed by the
     hub. Web **Settings → Companion pairing** also shows the companion QR.
   - **Open a pairing link:** `berrybot://bind` (or legacy `berrycompanion://bind`) opens the app's pairing
     flow. Confirm the hub before pairing.
   - **Enter manually:** supply the hub URL and access token printed by the
     hub. On iOS, enter just the domain/IP and optional port; the separate
     protocol menu defaults to HTTPS. You can also paste a full address, or
     paste a pairing link into either field to fill both values before tapping
     **Pair**. Use the hub address, not the web frontend address `app.hapi.run`.
3. The app checks reachability and protocol compatibility, then authenticates
   and stores credentials for that hub. A namespaced token such as
   `your-token:team` opens that namespace's sessions.

Use an **HTTPS hub origin**, for example `https://hub.example.com`. Both apps
identify hubs by origin; path prefixes are not retained. Your phone must be
able to reach the hub. `localhost` on a physical phone refers to the phone.
The network relay, an HTTPS reverse proxy, or Tailscale Serve can provide an
endpoint; see [Deployment](./deployment.md).

Android rejects HTTP URLs in manual entry, QR codes, deep links and saved hub
state, including debug builds. iOS manual entry defaults to HTTPS and accepts
HTTP only when explicitly selected or supplied in a full URL/pairing link. It
warns about unencrypted HTTP and never automatically downgrades HTTPS. HTTP
connection success still depends on system network policy. The iOS project
declares no ATS exceptions, so HTTP input acceptance does not guarantee a
working connection. Prefer HTTPS on both platforms.

Camera pairing is optional. Use manual entry on an iOS Simulator or any device
without a usable scanner.

After you pair a device with the access token, you can add a passkey for that hub in **Settings → Passkeys**. iOS syncs it through iCloud Keychain, and Android 9+ through Google Password Manager. On another device, choose **Sign in with a passkey** and pick the credential in the system sheet (it shows the Hub address): one check signs you in to that Hub, without typing its URL. Manual Hub entry remains available for long addresses or credentials without a discoverable address.

- Web and App passkeys use the shared `auth.hapi.run` relying party. Native builds need the correct app and signing identity in the RP’s association files; see the [auth contract](../api/client-contract/auth.md). Configure the Hub’s `BERRY_PUBLIC_URL` as its canonical HTTPS origin; no association files are needed on your own domain.
- Rotating the hub's access token, or deleting the passkey, signs out every device that signed in with it.
- See [Authentication](./authentication.md) for all sign-in methods.

## Sessions and everyday use

Start an agent on your computer with `berry-bot` and choose an installed agent, or
run a [specific agent command](./agents.md). The session appears in the app.

To create sessions from your phone, start a [Runner](./installation.md#runner-setup)
on the machine that will execute the agent:

```bash
berry-bot runner start
```

In the app, select **New Session**, choose an online machine, directory and
available agent, then create the session. Model and permission controls depend
on the agent and session capabilities. Configured workspace roots constrain
directory browsing and session creation.

| Capability | Current native behavior |
|---|---|
| Chat and permissions | Streaming messages, history, tool inspection, approvals and question answering on both platforms. |
| Composer | Text, photos/camera/files, drafts, queued-message actions, `/` command suggestions and steering when supported by the session. Both apps offer `@` references to other sessions, plus file references on Codex/Copilot. Android keeps a chosen session reference as one inline chip that is inserted, moved and deleted as a unit (`@name` on the wire); iOS, and file references on both apps, are editable text. |
| Android incoming shares | Share files, photos, text or links to Berry Bot, choose a session and confirm sending from its composer. The picker can switch paired hubs and explicitly restore stopped sessions. |
| Session controls | Both support pin, rename, stopping a turn and sending to resume an inactive session. Active sessions can be archived; inactive sessions can be reopened explicitly or deleted. |
| Files and Git | Open **Session files** from the chat menu to browse/search files, inspect Git status and read diffs. |
| Scratchlist | On iOS, tap the tray beside the composer attachment button to enter **Save draft** mode; Android uses the chat menu. Text and attachments sync within the session. |
| Dictation | Record audio, transcribe through a configured hub provider, then edit the inserted text before sending. |
| Usage and storage | Available only to the hub owner (`default` namespace). |
| Display | English/Simplified Chinese/Russian/Japanese, theme preferences, system text scaling and machine filtering on the session list. |

### Share to an Android session

In another app, choose **Share → Berry Bot**, then select a session. Use the hub
menu to choose another paired hub, or search the session list. A stopped
session asks for restoration before files can upload. Berry Bot adds the files and
any accompanying text to the session composer, preserving its existing draft;
review the content and tap **Send**.

Files use the existing attachment limits and image compression policy. Failed
files must be retried or removed before continuing. Before import, pending
content stays in private local storage for up to 24 hours, including while
pairing or recovering from process recreation. After import, ordinary Android
attachment behavior applies: leaving the chat discards unsent attachments.

### Session-list parity

Android and iOS use the shared base session-list order: global-pinned sessions,
project-pinned sessions, then your most recent input (`lastUserMessageAt`,
falling back to creation time) descending, with creation time and session ID
breaking ties; see [Session list](./session-list.md#ordering-and-grouping). The
Web sidebar and the Android list also group sessions by working directory — on
Android that grouping is a display switch, on by default, with a flat list as
the alternative; the iOS list is one list with pinned rows first, without
directory groups. The Web sidebar adds client-side search ranking and a sort and
filter menu. Both native apps mirror that menu: sort by last message or date
created, **Active first** (on by default; manual pins still come first), show
all, active or archived sessions, and an unread-only lens, alongside machine
filtering and relevance-ranked text search. Android adds a date range, and both
apps offer **Mark All as Read**. Rows in all three clients use the same presence
badges and show a running [attached job](./session-jobs.md). Android and iOS
README files describe their platform-specific filter presentation and session-row
differences.

Selecting an attachment starts its upload after preparation, before you send
the message or save the Scratchlist entry. Removing it requests cleanup of
unused uploads on a best-effort basis. See the [Privacy Policy](../privacy.md)
for storage and provider data flows.

On iOS, Scratchlist opens as a compact drawer above the same input field.
**Save draft** keeps the content without sending it; closing the drawer with
× leaves unsaved input intact. The drawer shows one recent draft, or just its
header while typing. **Take draft** keeps the saved entry and restores its
text and attachments. If the input is nonempty, choose **Append to input** or
**Save input, then take draft**. **Add to send queue** in the draft's menu is an
explicit send and removes the draft only after acceptance. A failed removal
can be retried without sending again. Tap the drawer header for the full list
and pull down to search text or filenames. The same menu offers edit, copy and
delete; editing an original draft commits text and attachments together on **Save**.
Cancelling an edit leaves the original unchanged.

Dictation uses the first configured provider that supports standard
transcription. The microphone stays hidden until provider discovery succeeds;
grant microphone permission when first using it. Configure providers on the hub
or through **Web Settings → Voice**. Native dictation inserts text and does not
send it automatically. See [Voice input and assistant](./voice-assistant.md).

### Features available through the web

On iOS, the remote terminal, realtime dictation, the voice assistant, the `$`
skills picker and Markdown export are the web app's alone. Android has all of
them natively: its terminal is a page of the chat, **Settings → Voice** holds
the voice setup, the composer's `$` menu inserts a skill, and **Export
conversation** offers JSON or Markdown. Work Graph has no client UI on any
platform: the hub keeps that ledger and serves it over `/api/work-graph`.
On iOS, the chat's … menu forks the current conversation, rewinds or forks at
a user message with a native history point, and exports the session as JSON.
Android offers the same fork and rewind from the actions under a message, plus
**Fork session** in the session list, which also covers an archived Codex
session. Session history actions also depend on the agent's capabilities.
Both apps display existing scheduled messages and can schedule new ones: the
composer's clock schedules a text-only send up to 7 days ahead (relative
presets or a specific time). Android's clock panel also creates repeat and
queue tasks, lists them in its pending panel with pause, run now, edit and
delete, and keeps their history; its session rows mark a task and its
conversation marks the prompts a task sent. On iOS those tasks stay web-only:
the prompts a task sends arrive like any other user message.
Android's full-text file export is a reader action, separate from exporting an
entire session.

## Multiple hubs and sign-out

On iOS, Settings lists your hubs: add or switch hubs and sign out there. On
Android, the home screen's hub menu lets you add or switch hubs, open Settings,
and sign out. You can keep several hubs paired, with one active at a time; session
lists and drafts belong to their hub. Signing out removes that hub's stored
credentials and attempts to unregister its push token.

Both apps refresh authentication automatically. Temporary network or server
failures retain paired credentials. A rejected access token or a freshly
issued token that is rejected again requires re-pairing with valid credentials.

## Notifications

Allow system notifications after pairing. Native notifications support
permission approval/denial and replies; a notification for the foreground chat
is suppressed locally because the conversation is already visible.

| App build | Push requirements |
|---|---|
| Upstream Google Play build | A current hub uses the encrypted push relay by default when no private FCM credentials are configured. Google Play services and FCM connectivity are required. |
| Upstream App Store build | A current hub uses the encrypted push relay by default. No Apple developer credentials are needed on the user's hub. |
| Private Android Firebase project | Bundle that project's client configuration and configure matching Firebase service-account credentials on the hub for direct FCM. |
| Android without Firebase configuration | Session features work; FCM push is unavailable. |
| Self-signed iOS build | Configure direct APNs or a self-hosted push relay with credentials matching the app's developer account, bundle ID and APNs environment. Follow the iOS README's signing instructions. |

The official push relay carries encrypted notification content and routing
metadata. It also works with hubs reached through another HTTPS setup. Private direct
FCM delivery uses an unencrypted notification data payload; direct APNs remains
encrypted. See [Notifications](./notifications.md#native-app-notifications)
and the [push contract](../api/native-companion-contract.md) for configuration.

Push registration covers every paired hub. On iOS, a notification tap finds
the hub that owns the session (active hub first) and switches to it before
opening the chat. Android opens the session against the active hub; if it
cannot be found, switch to its owning hub. Background notification actions on
both platforms try paired hubs to resolve the session.

## Troubleshooting

| Symptom | Check |
|---|---|
| Pairing cannot reach the hub | Use the HTTPS hub origin, verify phone network access and certificate trust, and check the hub's listening address or reverse proxy. |
| Protocol mismatch | Rebuild the app from the current source and update the hub; both apps require the hub protocol version to equal their supported version. |
| Re-pairing requested | Use the current access token, including the intended namespace suffix. |
| No machines for New Session | Start the Runner, verify its connection and namespace, and check agent availability on that machine. |
| Microphone missing | Configure a standard transcription provider and ensure the hub is reachable. |
| Notifications missing | Check OS permission, the build's Firebase/APNs configuration, provider connectivity and hub push settings. |

For development and conformance checks, use the platform READMEs and the
[client contract](../api/client-contract/index.md). Protocol fixture conformance
does not imply identical native and web UI features.
