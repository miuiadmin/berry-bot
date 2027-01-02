# Berry Bot iOS

**[Continuity requirements](../docs/ARCHITECTURE_CONSTITUTION.md) · C1–C8.** Test starting a new chat from an empty list with only the background device agent online. Bind the first message to the confirmed new session even if the user switches screens. On foreground return, reconcile the original session and pending approvals before retrying writes. Preserve the local reading position; a decoded heartbeat is not proof that missing messages were recovered.

Native SwiftUI/UIKit client for Berry Bot, independent of `web/` at the code level.
It shares the [client protocol](../docs/api/client-contract/index.md) and
web-generated golden fixtures vendored under `ios/Fixtures/` (no runtime or
test path reaches into `shared/`).

This README covers development builds.

## Upgrade compatibility

Berry Bot uses `berrybot://bind` and still accepts `berrycompanion://bind`.
Keep the shipping app and extension bundle IDs, signing team, Keychain services
and access groups, passkey RP, hub defaults and message cache paths unchanged.
Notification action IDs, encrypted push fields/AAD (including the original test
vector), server time header, MCP names, DSH fields and scratchlist paths are
protocol values shared with existing installations, not display branding.

## Current capabilities

The app provides sessions/chat, approvals and questions, new sessions,
attachments, scheduled sends, `/` command suggestions, `@` session/file references,
files/Git, Scratchlist, standard dictation, usage/storage,
settings and encrypted APNs notifications. It pairs with multiple hubs and
keeps one active. The chat's … menu also forks the conversation, rewinds or
forks at a loaded user message with a native history point (a separate sheet,
so transcript rows are untouched), and exports the session as JSON through the
Files save panel (Markdown export stays web-only). Session lists support machine filtering, pinning, rename and
archive (active) or reopen/delete (inactive), from the row's context menu or the
chat's … menu; sending to an inactive session or reopening it can resume it and
migrate the draft/navigation when the returned session ID changes.

Agent-displayed media (`display_image`, `display_video`, `display_media`) uses
MIME-based cards: images load automatically, while video, audio and other files
load only on request. Video/audio use native playback controls without autoplay;
leaving the row or backgrounding the app pauses playback. Loaded files can be
saved/shared, and supported documents open in Quick Look. Media that iOS cannot
decode (including unsupported WebM codecs) still offers save/share. Downloads use
the authenticated hub API, then private temporary files with a bounded per-chat
cache; the generated-media endpoint must still be available when first loading.

Model, permission and Codex collaboration controls follow the session's agent/capabilities;
usage/storage require the owner namespace. Settings → Usage shows session totals
and CLI account quotas reported by online runners. See the [native app guide](../docs/guide/native-apps.md)
for platform differences, web-only features and everyday use.

## Requirements

- Xcode 27.1 or newer (the app uses iOS 27.1 SDK APIs such as
  `UIHingeInteraction`).
- Deployment target: iOS 17.0; the Mac Catalyst build therefore requires
  macOS 14.
- Runtime dependencies (SPM, declared in `Packages/BerryKit/Package.swift`,
  used only by the `BerryUI` target): `swiftlang/swift-markdown` (GFM parsing
  for the custom renderer) and `raspu/Highlightr` (code highlighting, kept
  behind a protocol so it is swappable). `BerryProtocol`/`BerryClient` stay
  dependency-free.
- Rust `1.97.0` with the five iOS targets (`aarch64-apple-ios`,
  `aarch64-apple-ios-sim`, `x86_64-apple-ios`, `aarch64-apple-ios-macabi`,
  `x86_64-apple-ios-macabi`) to build `BerryClientUniffi.xcframework`:
  `bash rust/scripts/build-uniffi-xcframework.sh` (CI runs this before the
  simulator/Catalyst app builds).
- `BerryCore` (Apple platforms only) wraps the generated UniFFI Swift binding
  from `rust/crates/berry-client-uniffi/generated/swift` (`BerryClientFfi`,
  `TerminalClientFfi`, the `W1-07` presenter contract and `TimelinePresenterFfi`)
  over `SqliteStorage`. Its Swift copies live in
  `Packages/BerryKit/Sources/BerryCore/Generated/` and
  `Sources/berry_client_uniffiFFI/`; `bash ios/scripts/sync-uniffi-bindings.sh
  --check` fails when they drift from the Rust generated artifact (also
  enforced in `ios.yml`), and `bash ios/scripts/core-ffi-smoke.sh` runs the
  wrapper against the host `libberry_client_uniffi` dylib when cargo is
  available. `ios-next/` was retired in `2.2-W3-04`.
- `2.2-W3-04` links `BerryCore` into the `Berry` app and `BerryTests` targets
  (`Berry.xcodeproj` + shared `Berry` scheme): the app links
  `rust/target/BerryClientUniffi.xcframework` (iOS device + simulator + Mac
  Catalyst slices) and a build phase runs
  `rust/scripts/build-uniffi-xcframework.sh` when the framework is missing.
  `HubSession` owns a `BerryCoreHub` (SQLite state/outbox, persistent WS with
  reconnect, namespace subscription, core list/machine reads) and
  `ChatSession` consumes the core session stream plus `TimelinePresenterFfi`
  through `BerryCoreTimeline`. The legacy `MessageWindow`/`ChatInteractor`/
  `ChatModel` presentation pipeline remains until the next slice (see the
  `2.2-W3-04` ledger row).

## Build

Native chat scrolling architecture and acceptance checklist:
[Native transcript scrolling](../docs/native-chat-scrolling.md).

Open `ios/Berry.xcodeproj` in Xcode and run the shared `Berry` scheme, or from
the command line:

```sh
# App (simulator, no signing)
xcodebuild build -project ios/Berry.xcodeproj -scheme Berry \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO

# App (Mac Catalyst, unsigned; launching it needs signing, see below)
xcodebuild build -project ios/Berry.xcodeproj -scheme Berry \
  -destination 'platform=macOS,variant=Mac Catalyst' CODE_SIGNING_ALLOWED=NO

# UniFFI native library for the app (once; then Xcode links it)
bash rust/scripts/build-uniffi-xcframework.sh

# Package tests (macOS; protocol/client plus UI package tests)
swift test --package-path ios/Packages/BerryKit
```

CI runs package tests, the simulator build, and app-hosted transcript tests
on the `xcode-27` runner image via `.github/workflows/ios.yml` (triggered by
changes under `ios/**`).

### Linux verification (no Mac needed)

`ios/scripts/linux-test.sh` compiles and tests the non-UI targets
(BerryProtocol + BerryClient and their test suites, including the
`ios/Fixtures` golden suites) in a Swift Linux container:

```sh
ios/scripts/linux-test.sh                # full swift test in docker
ios/scripts/linux-test.sh --filter Chat  # extra args pass through to swift test
```

Requires docker; defaults to the `swift:6.1-noble` image
(`BERRY_SWIFT_IMAGE` overrides). The script rsyncs the package and the
fixtures into a repo-depth staging dir (`BERRY_LINUX_STAGE` overrides;
kept between runs so builds are incremental) and mounts it at `/work`,
so the tests' `#filePath`-relative fixture resolution works unchanged.
Always edit the real worktree files — every run re-stages them.

BerryUI (SwiftUI + swift-markdown + Highlightr) cannot build on Linux;
`Package.swift` drops the UI product/targets and their dependencies
under `#if os(Linux)`, and the script leaves those sources out of the
staging copy. The few Darwin-only APIs in BerryClient are conditionally
compiled (`#if canImport(Security)` for the Keychain store — Linux tests
use `InMemoryCredentialStore` through the `CredentialStoring` seam;
`#if canImport(CryptoKit)` for snapshot-file digests with an FNV-1a
fallback; `#if canImport(FoundationNetworking)` for URLSession types and
a delegate-based SSE transport where `URLSession.bytes` is unavailable).

### Protocol conformance fixtures

Run package tests from a full repository checkout. Test paths resolve
`ios/Fixtures/` relative to `#filePath`; copying only the package loses that
context. The Linux script stages the package and fixtures at the required depth.

| Suite | Coverage |
|---|---|
| `BerryProtocolTests` | Wire decoding, mode catalogs, versioned patches, and normalize → reduce → group projections against the golden fixtures. |
| `BerryClientTests` | Pagination fixtures through the message-window controller, chat pipeline/interactions, REST requests, authentication, SSE recovery, stores and push. |
| `BerryUITests` / `BerryTests` | Renderer logic and app-hosted layout, interaction, recycling and transcript behavior on supported Apple toolchains. |

Fixture conformance pins protocol/state semantics, not identical web/native
presentation. When changing fixture inputs or generation, run
`bun run gen:fixtures` at the repo root and include generated changes; never
hand-edit fixtures (copy regenerated files into `ios/Fixtures/`). See the shared
fixture guidance and
[UI development](#ui-development) for targeted app-hosted checks.

New-session directory regression checks: `ios/scripts/linux-test.sh --filter
'NewSession|RemoteDirectoryBrowser'` covers path queries and browser navigation;
`BerryTests/NewSessionDirectoryTests` covers the form's defaults, roster refresh,
offline machines and spawn validation. On a device, verify home → parent → a
project outside home, explicit workspace-root prefixes, `~/` and hidden-directory
completion, and clearing the input while machine health updates arrive. A
restored or selected offline machine stays selected until the user chooses an
online machine; its old path is never silently moved to another host.

New-session model pickers cover every creatable agent. Claude uses static
presets and Codex the machine catalog; agy, cursor, dsh and pi load
`/api/machines/:id/<flavor>-models`, while copilot, grok, kimi and opencode
probe the same route with `cwd` once the directory exists. Grok efforts, Pi
thinking levels and OpenCode variants follow the selected model; a restored
selection the catalog no longer offers falls back to Default, and Create waits
while a non-default selection is still being validated. Cursor lists ACP model
ids flat (no web-style variant drill-down) and always sends `model`.
`AgentModelCatalogTests` covers the option builders and reconciliation.

## Pairing

The app supports multiple hubs with one active selection. See the
[auth contract](../docs/api/client-contract/auth.md) for the wire rules.

- **Manual entry:** start `berry-bot hub --relay`, then *Enter Manually* → HTTPS
  hub address and access token → *Pair*. The address starts empty, with a
  separate protocol menu defaulting to HTTPS; type the domain/IP and optional
  port without a scheme. Pasting a full HTTP(S) URL updates that menu. A full
  companion or web pairing link pasted into either field fills both values
  for review — only submitting the form starts a connection. For a source-tree
  `bun run dev` hub, put an HTTPS reverse proxy or tunnel in front of
  `localhost:3006`; a physical phone must reach that endpoint. The app checks `GET /health`,
  requires `protocolVersion == ProtocolVersion.supported`, exchanges the
  token with `POST /api/auth` and stores credentials in the Keychain.
- **QR scan:** the in-app scanner accepts both hub QR forms —
  `berrybot://bind?hub=…&code=…` and the web direct-access URL
  `https://<web>/?hub=…&token=…`. Web **Settings → Companion pairing** also
  displays the companion QR.
- **Deep link:** opening `berrybot://bind` presents pairing confirmation;
  an already-paired hub can be selected directly.
- **Simulator:** use manual entry because `DataScannerViewController` is
  unavailable. Camera pairing is optional on physical devices too.
- **Passkeys:** Settings → Hubs → Passkeys manages this namespace's credentials.
  Web and App credentials share RP ID `auth.hapi.run`: a credential created in
  either client signs in to the same Hub from both. Configure the Hub's
  `BERRY_PUBLIC_URL` as its canonical HTTPS origin. Native sign-in is one
  system sheet; see [Address-free Passkey sign-in](#address-free-passkey-sign-in).
  A passkey session replaces the access token in secure per-Hub storage;
  silent re-auth exchanges `{passkeySession}` and treats its 401 as terminal.
  Registration also validates the Hub-bound user handle before system UI.
  Ceremonies need a signed build with Associated Domains enabled and
  `webcredentials:auth.hapi.run`, backed by
  `https://auth.hapi.run/.well-known/apple-app-site-association` (source:
  `web/passkey-site/.well-known/`). No association file is needed on a user's
  Hub domain. `PasskeysTests`, `PasskeyAuthTests`, and `PasskeyHubBindingTests`
  cover the wire flow and isolation rules. Discoverable-handle registration tests also run on non-Apple platforms;
  opaque-handle SHA-256 validation fails closed without CryptoKit.
- **Hubs:** Settings → Hubs switches between paired hubs and adds another.
- **Sign out:** Settings → Hubs → Sign Out removes that hub's credentials and
  falls back to another paired hub or pairing. A rejected access token, or a freshly
  issued JWT rejected again, triggers re-pairing. Temporary network/5xx refresh
  failures retain credentials.

The parser accepts HTTP URLs. Manual entry uses the selected protocol
(default HTTPS); HTTP must be selected explicitly or supplied in a full URL
or pairing link. The form warns that HTTP is unencrypted and may be restricted
by iOS. It never guesses HTTP for a local address or downgrades after a failed
HTTPS connection. Input acceptance is not a transport exemption.
`Berry/Info.plist` and the project build settings declare no ATS exceptions,
including no `NSAllowsLocalNetworking`. Use HTTPS endpoints for a reliable
pairing setup; HTTP behavior remains subject to system network policy.

Manual app-layer acceptance: pair → kill/relaunch → background/foreground →
pair a second hub and switch → sign out → scan both QR forms → open a deep
link for unpaired/paired hubs. Also check that transient hub failures preserve
pairing, while a rejected rotated token shows the sign-out banner.
Manual-entry form and system-paste behavior is covered by app-hosted
`ManualPairingFormTests` and `ManualEntryPresentationTests`; pure pairing
and auth behavior is covered by the package tests; this checklist is for the
app wiring and platform interaction.

## Push notifications

End-to-end encrypted APNs push; wire details live in the
[native push contract](../docs/api/native-companion-contract.md). Official
builds use the hub's default push relay. Self-signed builds need matching
provider credentials as described below.

**How it works**

- **Registration.** After the first successful pairing the app asks for
  notification permission (standard alert/sound/badge prompt — the Android
  timing: never on a pristine unpaired install), registers with APNs, and
  sends `POST /api/devices/register`
  `{token: <hex APNs token>, platform: "ios", deviceId: <stable UUID>,
  pushKey: <base64 32-byte key>}` to **every** paired hub — each hub pushes
  independently for its own namespace. Registration re-runs on every app
  start and token rotation (cheap upsert; heals reinstalls and hub-side
  pruning), and Settings → Notifications has a manual *Re-register push*.
  Sign-out sends a best-effort `DELETE /api/devices/register {token}` from a
  credentials snapshot taken before the Keychain wipe. There is no
  background retry queue (the Android WorkManager part has no iOS
  equivalent) — the next trigger heals transient failures.
- **E2E envelope.** The hub never sends plaintext through APNs. The wire
  notification is `{aps: {mutable-content: 1, alert: <generic>},
  berry: {v: 1, e: <envelope>}}` where `e` is
  `base64(nonce[12] || AES-256-GCM ciphertext || tag[16])` over the FCM
  data-contract JSON, keyed by this install's `pushKey` with AAD
  `berry-push-v1`. Whether the hub delivers via direct APNs or a relay is
  entirely hub-side — the app only ever registers and decrypts.
- **Notification Service Extension.** The `BerryNotificationService` appex
  decrypts on device: reads the push key from the shared Keychain access
  group (`$(AppIdentifierPrefix)run.hapi.companion.push`,
  after-first-unlock so lock-screen pushes decrypt), swaps in the real
  title/body, stamps the action category, and stores the decrypted fields in
  `userInfo` for the tap/action handlers. Undecryptable payloads deliver
  the generic alert unchanged. The appex links nothing beyond the SDK — it
  carries an SDK-only copy of the BerryKit `PushEnvelope` decrypt, kept honest
  by the shared test vector.
- **Actions.** `permission-request` → Allow / Deny; `ready` → inline
  Reply. `input-request` previews the first question, remaining question
  count and session name, with tap-to-open only (no approval or Reply
  action). Apple Watch mirrors the preview; answer on
  the phone. Handlers run in the notification
  delegate's async completion and resolve the owning hub Android-style
  (active hub first, then the roster; 404 "Session not found" / 403 = try
  the next hub) — approve/deny post `{}`, reply posts `{text, localId}`.
  Failures surface as a local notice instead of vanishing. A tap deep-links
  to the session chat. With several paired hubs and a session the active
  list does not know, the tap first locates the owner with
  `GET /api/sessions/:id` (same hub order and 404/403 rules) and switches
  to it; a miss or unreachable owner opens against the active hub. A push
  for the chat currently on screen is suppressed (the in-app SSE stream is
  already showing it).

**Layer map**: `BerryClient/Push/` (envelope + payload + key, Linux-tested),
`Endpoints/DeviceEndpoints.swift` (register/unregister),
`Berry/Models/PushCoordinator.swift` (registrar + delegate + action runner),
`BerryNotificationService/` (the appex). The AES-GCM decrypt and the contract
test vector are verified by `BerryClientTests/Push/*` — structural checks run
in the Linux container, the CryptoKit vector/tamper tests on Darwin CI.

### Self-signed builds with push

1. Select a paid/organization team under *Signing & Capabilities* for both
   the `Berry` app and `BerryNotificationService` extension. Use bundle IDs
   registered to that team. Free personal teams cannot sign push entitlements.
2. Keep the same Keychain access group in both targets:
   `$(AppIdentifierPrefix)run.hapi.companion.push`. The app also declares
   `aps-environment: development`; distribution signing determines the final
   entitlement. The extension shares the key through `keychain-access-groups`,
   not an App Group container.
3. Configure the hub with `BERRY_IOS_PUSH=apns` and `APNS_KEY_P8_PATH`,
   `APNS_KEY_ID`, `APNS_TEAM_ID`, and `APNS_BUNDLE_ID` matching the signed app.
   Set `APNS_ENV=sandbox` for development tokens or `production` for
   distribution tokens. Alternatively use a self-hosted push relay with
   matching provider settings. The official relay cannot send to an arbitrary
   self-signed app. See [transport configuration](../docs/api/native-companion-contract.md#transports-self-host-direct-apns-vs-official-relay).

APNs availability on a simulator depends on the host/runtime and signing
setup. Use `xcrun simctl push <simulator> <bundle-id> <payload.json>` for local
notification injection, with `berry.e` encrypted using that install's push key.
This checks local handling, not provider delivery. Verify registration,
background/lock-screen delivery and actions on a signed physical device.

## Layout

| Path | Responsibility |
|---|---|
| `Berry.xcodeproj/` | App, notification extension and app-hosted tests. App sources use Xcode synchronized folders. |
| `Berry/Models/` | `AppModel` pairing/navigation, active `HubSession`, per-chat `ChatSession`, and `PushCoordinator`. |
| `Berry/Features/` | SwiftUI screens and app models for pairing, sessions, chat, new sessions, files, Scratchlist and settings; UIKit transcript hosting. |
| `Packages/BerryKit/Sources/BerryProtocol/` | Foundation wire models, catalogs, pairing parser, versioned patches, chat reduction, message-window logic and Git parsers. |
| `Packages/BerryKit/Sources/BerryClient/` | Auth/REST/SSE, stores and disk snapshots, message windows, chat interaction, attachments, dictation, push and testable feature logic. |
| `Packages/BerryKit/Sources/BerryUI/` | Reusable Markdown, syntax highlighting, diff rendering, theme and typography. |
| `BerryNotificationService/` | SDK-only extension that decrypts APNs content using the shared Keychain key. |
| `Packages/BerryKit/Tests/`, `BerryTests/` | Package and app-hosted verification. |

The app owns navigation, lifecycle and screen presentation; BerryKit supplies
protocol, transport, testable feature logic and reusable UI. `BerryProtocol` and
`BerryClient` build without the UI dependencies on Linux.

The active hub maintains a global SSE connection; an open chat adds a
session-scoped connection. Chat event handling is ordered through the window
actor. Preserve per-hub credentials/drafts, version watermarks, resume cursors
and superseding-session navigation when changing this wiring. The transcript
uses `AnchoredTranscriptList` (`UICollectionView` with SwiftUI hosting) and
prepares Markdown off the main thread; see
[native transcript scrolling](../docs/native-chat-scrolling.md).

## Composer references

Type `@` at the start of a word to find another conversation on the active hub.
The picker follows Web eligibility/search/ranking: conversations with content
(including untitled ones), no empty stubs/current session/duplicate native-agent
sessions, and archived conversations only once a search is typed. Codex and
Copilot additionally search session files (50 results, best-effort); session
suggestions stay available while file search is pending or fails.

Selecting replaces only the token at the caret and preserves surrounding text.
Session references are editable Markdown `[title](/sessions/id)` using the same
wire format as Web rich mentions; native input does not render inline chips.
Codex files insert `@"path"` with escaping; Copilot inserts `@path`. Drafts,
queueing, scheduled sends and Scratchlist retain the serialized reference text.
Suggestions close during text selection, IME composition, blur and Scratchlist
input. The selection-aware native editor retains the one-to-six-line layout.

Regression suites: package `ComposerMentionSuggestionsTests`,
`ComposerMentionFilesTests`, `SessionMentionMetadataTests` and the mention cases
in `ChatInteractorTests`; app-hosted `ComposerMentionPresentationTests` covers
caret replacement, focus, marked text and layout. On a connected device, check
Chinese input, VoiceOver selection, file lookup with an offline CLI, and send a
reference from each supported file-mention agent.

## Scratchlist workflow

The composer tray toggles a session-local `chat` / `scratchlist` destination.
Scratchlist mode shows one recent draft, or just a header while the input is
focused or when using accessibility text sizes, and an explicitly labelled
**Save draft** action. Tap the header to open the full list, or × to return to
chat. Closing the drawer preserves input; taking a draft or accepting a queue
send returns to chat mode. The queue remains a
separate, automatically delivered surface.

Text and attachments park as one snapshot. Failed saves retain input and
retry the same entry ID. Taking a saved attachment creates a borrowed hub
reference, without resuming the session; an explicit chat send stages it to
the active/resumed session's upload directory. Queue actions do not consume
the composer and use a stable local ID for the saved entry version. A failed
post-acceptance deletion retries removal only. The full inventory uses one
navigation stack for reading and transactional editing, with discard guards
and editor identities protecting against late uploads.

Inventory rows show two lines of text, an attachment count, **Take draft** and
a menu for queueing, editing, copying and deleting. Pull down for search
(including attachment filenames); full filenames and relative timestamps live
in the detail view. The editor's + menu offers photos and files. Empty states
and routine chrome avoid explanatory paragraphs; failures stay inline with
their recovery action, without a duplicate toast.

Regression suites: package `ScratchlistComposerWorkflowTests`,
`ScratchlistAttachmentFlowTests`, `ScratchlistStoreTests` and
`ComposerAttachmentsTests`; app-hosted `ScratchlistScreenModelTests` and
`ScratchlistPresentationTests` (including transcript-anchor preservation).
The presentation suite attaches light/dark, compact, accessibility, inventory
and editor renders. Manually check keyboard/VoiceOver, conflict choices,
photo/file retry, and inactive-session sending on a connected device.

## UI development

### Localization catalog

`Berry/Resources/Localizable.xcstrings` is **manually managed**, including every
entry's `"extractionState" : "manual"`. Keep `SWIFT_EMIT_LOC_STRINGS = NO` for the
app/extension in Debug and Release. That setting disables compiler extraction;
it does **not** prevent the Xcode editor from synchronizing or saving a catalog.
Unspecified ownership can still turn entries into `stale` during synchronization.

Use Xcode's native catalog formatting (key order, spacing, escaping), not a
generic JSON formatter. After adding or editing translations, run from repo root:

```sh
python3 ios/scripts/localizations.py --check   # read-only ownership check; no Xcode needed
python3 ios/scripts/localizations.py --fix     # macOS/Xcode: mark manual, normalize native format
```

The normalizer uses `xcstringstool` on a temporary copy, verifies that all keys,
translations, plural variations and comments survive, and writes only if needed.
It never deletes real entries: review/remove unwanted auto-extracted additions
before `--fix`, rather than silently making them permanent. Keep dynamic values
and decorative text verbatim in SwiftUI where they are not localization keys.

CI checks manual ownership, tests normalization idempotence, and verifies that
building/testing does not rewrite the catalog. Formatting is delegated to the
installed Xcode rather than reimplementing its ordering in Python; `--check`
does not enforce one Xcode version's byte-level formatting on another version.

After migrating an existing checkout, use **Product → Clean Build Folder** if
Xcode still synchronizes old extraction results, then rebuild/reopen and inspect
the diff. Do not hide the file with `.gitignore`, `skip-worktree`, or restore it
unconditionally: real translation edits must remain visible and committed.

### iPad navigation and resizing

iPad uses a two-column `NavigationSplitView`: sessions in the sidebar and a
separate detail navigation stack for chat → files/viewer/process pages. The
sidebar requests 280–360pt (320pt ideal); the system collapses the same view
hierarchy in compact windows. Foldable iPhones (iPhone Duo) use the same split
once `UIHingeInteraction` (iOS 27.1+) reports a hinge: unfolded shows both
columns, folded collapses to the phone stack without recreating the chat. Other
iPhones keep their single `NavigationStack`. The phone-width session list puts
Settings on the leading edge and the filter on the trailing edge; on iOS 26+
New Session sits beside the bottom search field (as in Messages), while iOS
17/18 keeps it in the top bar. A side-by-side sidebar drops its inline
"Sessions" title, keeps search at its top and moves the filter beside
Settings, because the system sidebar toggle shares the trailing edge. On the
folded Duo's 678pt outer screen the system moves Back and toolbar actions into
a vertical side bar, so
the session list drops its "Sessions" title (the empty top bar disappears) and
the chat uses the leading-aligned system title/subtitle instead of the centered
custom header (no agent icon). The chat title minimizes once the reader scrolls
toward newer output (restoring only at the transcript top), and the composer
sits 16pt closer to the home indicator while the text field is unfocused.
Cold starts and hub switches show **Select a session** until the user chooses
one; notifications and new sessions can open an ID before its list row arrives.
Selection and nested navigation are in memory, not restored across launches.

`SessionNavigationState` owns selection, detail path and column visibility;
neither window geometry nor sidebar filters may clear them. Reopening the
selected session preserves its file page. A different/superseding session resets
the entire detail stack, but a late superseding callback cannot replace a chat
the user has since selected. Only explicit removal events or successful
archive/delete operations clear the current selection (on iPhone they pop that
chat), never optimistic list removal/rollback.

The detail's identity is hub/session-based, so resizing preserves the existing
chat, draft, attachment tray and transcript anchor. Native menus/sheets remain
native; the hub sign-out and attachment dialogs are anchored to their buttons.
The explicit scene manifest disables additional Berry Bot windows, **not** Split
View/Stage Manager with other apps. Do not enable scene-manifest generation
(which generates multiple-scene support) or require full screen. Multiwindow
and third-column inspectors are not implemented; the menu commands and
composer drag/drop described under [macOS](#macos-mac-catalyst) also work with
an iPad hardware keyboard and Files drags.

`SessionNavigationTests` covers navigation/removal policy and the built scene
manifest. `SessionSplitPresentationTests` runs on an actual iPad simulator and
uses the production split shell/list plus a real, non-networked chat specimen:
selection, compact programmatic opening, nested Back, filtering, resizing,
reading anchors, draft/attachment retention and surface/subscription lifetime.
CI keeps the iPhone suite and adds iPad Air 11-inch (M2). Locally, the same
tests also run on `iPhone-Duo` (iOS 27.1 runtime); the script boots it folded
(outer 466×678pt, compact), and wide cases use the unfolded 951×669pt inner
screen. On both screens the system shows a vertical status bar on one side
(84pt horizontal safe area) and moves toolbar items into a vertical bar there.
Run it locally with:

```sh
BERRY_TEST_DEVICE_TYPE=com.apple.CoreSimulator.SimDeviceType.iPad-Air-11-inch-M2 \
  ios/scripts/test-transcript.sh \
    -only-testing:BerryTests/SessionNavigationTests \
    -only-testing:BerryTests/SessionSplitPresentationTests
```

Optional specimens: set `TEST_RUNNER_BERRY_IPAD_CAPTURE` to a **new temporary
directory**; these are synthetic test conversations, not release screenshots.
Before release, manually verify mini/11/13-inch portrait and landscape,
one-third/half-screen and Stage Manager resizing, keyboard docking/floating and
hardware-keyboard transitions, light/dark, Chinese/English, Dynamic Type and
VoiceOver. Check settings/new-session/Scratchlist/inspection sheets while
resizing, notification navigation, and background/foreground reconnection.

### macOS (Mac Catalyst)

The same `Berry` target and notification extension build for Mac Catalyst with
the Mac idiom (`TARGETED_DEVICE_FAMILY = 1,2,6`, "Optimize Interface for
Mac"), so windows render 1:1 with native Mac controls instead of the 77 %
scaled iPad app. The Mac app keeps the `run.hapi.app` bundle ID (no derived
`maccatalyst.` prefix): it is the same App Store purchase and replaces the
iPad app on Apple silicon Macs. Both use the `~/Library/Containers/run.hapi.app`
container and the same Keychain group, so existing pairings (and the
notification permission) carry over; a locally signed Catalyst build opened
directly into the iPad app's paired hub. Mac signing uses `Berry-macOS.entitlements` /
`BerryNotificationService-macOS.entitlements` (App Sandbox, outgoing network,
microphone, user-selected files, Mac APNs environment).

Mac-specific behavior, compiled with `targetEnvironment(macCatalyst)`:

- The window always uses the split (sidebar list style, denser rows) with a
  unified toolbar and a 480×480pt minimum size. The NSToolbar drops the
  custom `.principal` chat header, so the chat uses the system title (as on
  the folded Duo); keep the titlebar title visible, it carries that title.
- Reading typography steps down to a 14pt body (`BerryTypography` platform
  scale 0.875); system text styles already resolve to Mac sizes.
- Pairing hides the live QR scanner (VisionKit `DataScannerViewController` is
  unavailable); manual entry, pasted pairing links and `berrybot://`
  links remain. Web links open in the default browser, not an in-app Safari
  sheet. Sheets use page sizing so long forms are not clipped.
- Return sends from the composer and picks the first `/` or `@` suggestion;
  Shift/Option-Return insert a newline, IME composition is never intercepted,
  and ⌘↩ still sends. Scratchlist drafts keep Return as a newline.

Shared with iPad: the menu bar / hardware-keyboard commands in
`AppCommands.swift` — New Session ⌘N, Settings ⌘, Toggle Sidebar ⌃⌘S, and a
Session menu (Session Settings ⌘I, Session Files ⌘⇧O, Rename, Export, Stop ⌘.,
Previous/Next Session ⌥⌘↑/↓). Dropping files on the composer or pasting an
image-only clipboard or copied files adds attachments
(`ItemProviderAttachmentLoader` copies the provider file before preparing it).

Run locally: Xcode → `Berry` scheme → **My Mac (Mac Catalyst)** with your team
selected; the first run creates the Mac Catalyst development profiles. An
ad-hoc signed build launches but cannot write the Keychain, so pairing fails
with "Could not save". Regression checks run on the Mac directly (CI does the
same, unsigned):

```sh
xcodebuild test -project ios/Berry.xcodeproj -scheme Berry \
  -destination 'platform=macOS,variant=Mac Catalyst' \
  -enableCodeCoverage NO -parallel-testing-enabled NO CODE_SIGNING_ALLOWED=NO \
  -only-testing:BerryTests/SessionNavigationTests \
  -only-testing:BerryTests/SessionSplitPresentationTests \
  -only-testing:BerryTests/TranscriptGeometryTests
```

`TranscriptTypographyTests` stay on iOS simulators: content-size overrides do
not scale Mac-idiom windows. Coverage must stay off for Catalyst test builds
(the instrumented `cmark-gfm` dynamic product fails to link). Before release,
manually check window resizing to the compact collapse, full screen, light/dark,
Chinese/English, VoiceOver and full keyboard access, notification delivery
and click-through, and reconnection after sleep.

### Reading typography

`BerryUI` separates color palettes (`BerryTheme`) from resolved Dynamic Type
metrics (`BerryTypography`). Install `.berryTypography()` at a presentation root,
outside `AnchoredTranscriptList`; hosted rows inherit those metrics. Do not
scale the resolved values again. Body/user/composer text starts at 16pt,
inline code at 15pt, code/diffs/terminal at 14pt, and captions at 12pt.
Body and code add 3pt and 2pt of scaled inter-line spacing respectively.

The transcript and composer share a centered, at-most-720pt reading column
with 16pt minimum side margins. Font, Bold Text, locale, and effective width
changes invalidate height measurements while preserving the reading anchor.
Ordinary streaming updates retain unchanged hosting roots and measurements.

User messages stay fully expanded through 8,000 characters and 120 source lines,
even when they span multiple screens. Only larger payloads fold to a preview
bounded to 2,000 characters / 24 lines. The folding threshold is separate from
the preview budget; both bound the actual text passed to layout. **View full
message** opens a screen-owned reader with one 4,000-character / 80-source-line
part mounted at a time, previous/next navigation, and exact full-content copy.
Paging preserves Unicode and whitespace without scanning the entire payload on
open. The reader survives cell recycling and pauses hidden history/tail following;
closing it preserves the reading position. Stored/sent messages are never truncated.

The UIKit transcript suite covers typography changes, recycling, shrinking
text, tablet/phone widths, and tail following. Optional deterministic visual
specimens cover light/dark/OLED, mixed Chinese/English, code, tables, diffs,
approvals, and the actual composer. They use a non-networked test interactor;
they are **not** live conversations or App Store screenshots. Capture into a
new temporary directory, never over the release gallery:

```sh
TEST_RUNNER_BERRY_TYPOGRAPHY_CAPTURE=/tmp/berry-typography-review \
  ios/scripts/test-transcript.sh -only-testing:BerryTests/TypographySnapshotTests
```

### Session settings

The chat gear presents a single-page model/effort and permission/collaboration
form. All selections use native menus; permission explanations, high-risk
indicators, model-loading/retry states and update feedback remain in the form.
Changes apply immediately; Done only dismisses. Models follow each agent's
catalog: Claude presets, the Codex session catalog, and for live sessions the
`/api/sessions/:id/<flavor>-models` routes (agy uses its machine catalog; grok
and copilot skip terminal-controlled sessions). Copilot, cursor, dsh, grok and
kimi offer a Default/Auto row; opencode, agy and pi switch between listed
models only, and Pi switches with a `{provider, modelId}` reference. Grok and
OpenCode efforts come from their `*-reasoning-effort-options` routes (OpenCode
hides options that still describe the previous model); Pi shows the current
model's thinking levels. On regular-width windows the
production toolbar button anchors an iPad popover; compact windows adapt that
same presenter to a medium/large sheet (large for accessibility text).

Run the configuration and real-presentation tests on both phone and tablet:

```sh
ios/scripts/test-transcript.sh \
  -only-testing:BerryTests/SessionConfigTests \
  -only-testing:BerryTests/SessionConfigPresentationTests

# Pick a device type supported by your installed runtime:
# xcrun simctl list devicetypes
BERRY_TEST_DEVICE_TYPE=com.apple.CoreSimulator.SimDeviceType.iPad-Pro-11-inch-M5-12GB \
  ios/scripts/test-transcript.sh \
  -only-testing:BerryTests/SessionConfigTests \
  -only-testing:BerryTests/SessionConfigPresentationTests
```

The script creates and deletes an isolated simulator. Set
`TEST_RUNNER_BERRY_SESSION_CONFIG_CAPTURE` to a new temporary directory for
non-networked specimens (not App Store screenshots). A widened phone window
is not a substitute for the native iPad anchor test. For AXe-driven menu and
Done checks, run only
`SessionConfigPresentationTests/testNativeDevicePresentationIsAnchoredOnIPadAndAdaptsOnIPhone`
with `TEST_RUNNER_BERRY_SESSION_CONFIG_INTERACTIVE_SECONDS=180`; leave the panel
open when the pause ends. Manually check rotation and Split View/window resizing,
menu checkmarks and risk announcements, and that closing preserves the chat's
draft and reading position.

### Tool inspection

Inline approvals use a neutral card with a quiet pending/submitting/handled
status, a full-input link, and adaptive action rows. `ChatActionButtonStyle`
owns the complete 44pt minimum target (10pt corners); do not add system bordered
button padding or another minimum label height. Approvals, question navigation
and plan actions share only this style, never their submission semantics.
Queued-message actions also keep 44pt targets and stack when the column is too
narrow. Native alerts, sheets and form controls retain their system styling.

`PermissionActionPresentationTests` covers flavor gates, action geometry, busy
and already-handled states, failures, themes and large text. To capture isolated,
non-networked approval specimens, set `TEST_RUNNER_BERRY_APPROVAL_CAPTURE` to a
new temporary directory and run it through `ios/scripts/test-transcript.sh`.

Plan proposals (`ExitPlanMode` / `exit_plan_mode`) are reading documents, not
activity summaries: their complete `input.plan` Markdown stays visible in the
conversation, before any approval controls. The same renderer is used in the
inspector; null output does not show a misleading "No output" placeholder.
Shared Codex proposals expose **Implement plan** and **Continue planning** only
when the active session's `agentState.codexPlanProposalId` matches the tool-call
id. Implementation uses the dedicated plan endpoint, not permission approval;
continue hides that proposal’s action menu locally and focuses the composer,
preserving its draft and plan mode without sending a message. The plan document
remains readable, and a new proposal gets a fresh menu. Pending/error state
survives row recycling. Withdrawn, historical and child proposals stay read-only
(an outstanding operation/error can still be shown).
Plans are prewarmed in the chat Markdown cache and never use the ordinary
tool-output preview/paging budget. The inspector retains raw fields under Source.

Tool summaries open a native large sheet instead of expanding their output
inside the conversation. Tool groups also stay as one summary row: tapping one
opens a native lazy list in the same inspector. Calls remain chronological, with
each new presentation initially positioned at the latest tool. Streaming never
scrolls the list; **Latest tool** explicitly returns to its end. Details push
inside the same sheet, retaining the list position on Back. Both levels keep a
toolbar Close action and native swipe dismissal. The inspector resolves stable
group/tool IDs from live data; output-only changes do not reconfigure unchanged
group summaries in the transcript. Group headers prioritize total calls over
category counts.
File/image summaries show the action and basename; commands use a bounded preview.
Success is quiet, while running/errors remain visible; every row keeps a 44pt target.
Edits show their recorded input, with a separate **View current file** action.
Task/Agent sidechains open a process page; approvals and question answering remain in
the conversation/process, not in the read-only inspector.

Question inspectors show recorded selections, custom answers and notes with
Markdown questions/options. `request_user_input` also restores answers from
historical results; live permission answers take precedence. Answered cards
avoid duplicate results, but retain errors and the full input/result/answers
under **Source**. Answer submission remains in the conversation.

Synchronous questions use a dedicated inline card, not the orange approval
footer. Only one question is shown at a time: single-selection taps advance
to the next question, while multiple-selection and text questions use **Next
question**. **Previous question** retains all choices and notes; the last step
always requires **Submit answer**. Recommended labels are display-only badges,
never default selections or rewritten wire values. Other-answer/note fields
expand on demand; text-only questions and prefilled drafts show them immediately.
Codex choice questions with `isOther: true` also offer **None of the above**.
Selecting it stays on the current question and focuses optional notes; empty
notes are valid. Its wire value remains `None of the above` in every language,
and recorded answers/notes appear in summaries and details. Requests without
`isOther` (including Pi and MCP forms) keep their existing choices.
All form state survives transcript-cell recycling for the retained request.
Successful records collapse to answer summaries; missing recorded answers are
shown as handled, not inferred from local drafts. Ordinary approvals retain their approval footer.

Question tests include pure navigation/answer-building checks and app-hosted
layout/recycling specimens (fake data; no live agent or saved credentials):

```sh
TEST_RUNNER_BERRY_QUESTION_CAPTURE=/tmp/berry-question-review \
  ios/scripts/test-transcript.sh -only-testing:BerryTests/QuestionAnswerDraftTests \
    -only-testing:BerryTests/QuestionCardPresentationTests
```

Inspection pauses transcript tail-following and hidden history paging, without
opening another SSE subscription. Closing returns to the reading anchor;
opening/closing at bottom does not itself show **Back to latest**. The button
appears when the transcript is far enough from bottom (or the live tail has been
trimmed), and explicitly resumes following. Trimmed records remain visible as
labeled, read-only snapshots; missing groups retain their last membership,
without switching to another group. Incomplete history is labeled and can be
loaded from the conversation after closing the inspector. Large text is loaded
in 20,000-character parts and can be copied in full; large diffs use paged source
instead of eager rows.

The inspector recognizes namespaced command/script/patch calls. File reads use
source-language highlighting; web/agent prose uses Markdown (large documents
fall back to paged source). Common nested result envelopes are unwrapped, with
command exit/status metadata kept visible. **Source** reveals the original
input/result, including fields not shown in the preview; mixed text/media
results stay JSON instead of losing non-text blocks.

The app-hosted suite covers selection, live updates, native sheet presentation,
2/42/240-call lists, initial positioning, detail navigation, surface handoffs,
Unicode paging, and reading-position preservation. Native swipe gestures and
release-device animation smoothness still need manual acceptance. Transcript
specimens run the real ChatModel/ChatTranscriptView with fake HTTP and closed
loopback SSE; sheet specimens are non-networked. Both use deterministic test
records, not live sessions or App Store screenshots. Capture into a fresh directory:

```sh
TEST_RUNNER_BERRY_TOOL_CAPTURE=/tmp/berry-tool-review \
  ios/scripts/test-transcript.sh -only-testing:BerryTests/ToolInspectionPresentationTests \
    -only-testing:BerryTests/ToolTranscriptPresentationTests
```

### Home filtering

Home keeps a fixed Sessions title: hub switching on the leading edge,
**Sort & Filter** and New Session on the trailing edge. The native menu mirrors
the web sort and filter menu: **Sort By** last message (default) or date
created, **Active First** (on by default: connected sessions lead the pinned
and recent sections, below manual pins), **Show** all / active only / archived
only, an **Unread Only** lens, a **Machine** submenu (two or more machines)
and **Mark All as Read** (shared read state, confirmed first). Only applied
filters add a summary line; a non-default order just tints the menu button.
The status and unread filters keep the iPad's selected chat listed.
The search field (`.searchable`) ranks matches with the web relevance rules
(`SessionListSearch`: title, worktree, summary, agent, machine, path and id;
every word must match; `*`/`?` wildcards) while keeping pinned sections first;
relevance ties use the base order, not the chosen sort, as on web.
Sort and Active First persist app-wide (`SessionListOrderPrefs`). Filters and
search are transient per home/hub and never select a new session's machine.
Options/counts come from all session summaries, including historical machines;
the online roster supplies names only. Missing names use a labeled short ID.
Session-count updates do not reorder options or reset the list's scroll position.

Each row's agent icon carries the web presence badge (one mark per state):
solid green pulsing while working, solid blue pulsing when only background
tasks run, a green ring when connected and waiting, and a power mark when
stopped or archived. Pending requests stay a separate attention symbol on the
second line. A running [attached job](../docs/guide/session-jobs.md) counts as
working even when the agent is idle or disconnected, keeps the session under
**Active Only**, and replaces the project on the second line with
`label · remaining or percent · elapsed` (amber `no heartbeat` after 15
minutes; no progress bar). Job patches are versioned like web's: a lagged
heartbeat cannot resurrect a cleared job.

App-hosted filter tests use observable in-memory stores (no network or pairing).
Optional layout captures are test specimens, not live or App Store screenshots:

```sh
TEST_RUNNER_BERRY_HOME_CAPTURE=/tmp/berry-home-review \
  ios/scripts/test-transcript.sh -only-testing:BerryTests/SessionListFilterTests \
    -only-testing:BerryTests/HomeFilterPresentationTests
```

## Notes

- The `berrybot://` URL scheme is registered via `Berry/Info.plist`,
  alongside the camera (QR pairing + attachment capture) and microphone
  (dictation) usage strings, plus `NSLocalNetworkUsageDescription` for hubs
  on the local network; everything else is generated through
  `GENERATE_INFOPLIST_FILE` + `INFOPLIST_KEY_*` build settings. The modern
  out-of-process `PhotosPicker` needs **no** photo-library permission, so
  there is no `NSPhotoLibraryUsageDescription`.
- Settings → Devices (`MachinesView`) renders `2.2-W0-11` machine health cards
  from the shared `MachineCardViewModel` (`BerryProtocol`): CPU/RAM/disk/load,
  uptime, collected/stale state, runner build and A/B slot + drain lease;
  offline and missing-health states are explicit, refreshed every 20 seconds
  and by pull-to-refresh. Settings → Permissions (`PermissionsGuideView`)
  guides Notifications, Local Network and Files access with a direct
  system-Settings action.
- `run.hapi.app` is the bundle id; signing is `Automatic` and CI builds
  with `CODE_SIGNING_ALLOWED=NO`.
- CI uses the runner's default Xcode; each job prints `xcodebuild -version`
  first so failures are attributable to a toolchain bump.

Unread state uses the hub’s [revision read-state contract](../docs/api/client-contract/read-state.md).
Only a foreground transcript laid out at the latest tail acknowledges content.
Local pending reads persist before the dot clears and retry when connectivity returns.

### Address-free Passkey sign-in

Pairing → **Sign in with a Passkey** runs one system ceremony; there is no
options request and no discovery/confirm step:

1. The app self-issues the challenge
   `{"v":2,"operation":"login","channel":"native","iat":<epoch ms>,"nonce":<32 random bytes, base64url>}`
   (`PasskeyAssertionRequest.nativeLogin(now:)`, mirroring the web
   `createPasskeyNativeLoginChallenge` contract) and asks for
   a resident credential on RP `auth.hapi.run` with user verification
   required, no allow list, and no extensions.
2. The selected credential's v2 user handle names the Hub (HTTPS implicit).
3. `GET /health` on that Hub, then `POST /api/passkey/login/verify {response}`.
   The Hub accepts the self-issued challenge once, within five minutes of
   `iat` (one minute of clock skew), and verifies the assertion itself; the
   handle is only a locator.

A handle that does not name its Hub (long addresses use an opaque, hash-bound
handle; the handle holds 46 ASCII authority bytes plus a 16-byte account tag)
fails with `PairingFailure.passkeyHubAddressRequired` before any request, and
the app opens manual passkey entry. With a typed Hub URL the order is
`/health` first (no prompt for an unreachable Hub), then the ceremony; the
handle must belong to that Hub (`PairingFailure.passkeyWrongHub` otherwise),
then verify. The self-issued challenge is not Hub-bound, so an assertion is
only ever posted to the Hub its handle names; credentials with pre-v2 handles
cannot be matched and must be re-registered. Registration still uses Hub-issued, Hub-bound v1 challenges and
validates the handle's Hub origin (or hash) before opening system UI. No
central server is required; the credential must be available through the
local/synced provider.
