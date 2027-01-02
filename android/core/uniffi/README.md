# :core:uniffi — shared Berry Core client for Android

The Rust `berry-client-core` exposed to Kotlin over UniFFI (`berry-client-uniffi`):

- `src/main/java/uniffi/berry_client_uniffi/berry_client_uniffi.kt` — generated
  Kotlin binding (tracked; regenerate with `bash rust/scripts/uniffi-bindings.sh`
  from the repo root, then copy it here, or run `android/scripts/build-rust.sh`
  which syncs it and applies the Kotlin 2.x patch).
- `src/main/jniLibs/<abi>/libberry_client_uniffi.so` — native library, **not
  committed**. Build it with `bash android/scripts/build-rust.sh` (arm64-v8a +
  x86_64; needs the Android NDK, Rust Android targets and cmake).
- `src/main/kotlin/app/berry/uniffi/BerryCoreClient.kt` — coroutine-friendly
  wrapper (`BerryCoreClient`, `BerryCoreTerminal`): SQLite persistence
  (`BerryCoreClient.open(config, dbPath)`), notifications as a `SharedFlow`,
  and the full REST/WS/snapshot/outbox/terminal surface.

JVM unit tests (`./gradlew :core:uniffi:testDebugUnitTest`) drive the real Rust
core through JNA when the host build is loadable
(`-PberryUniffiHostLibDir=<dir with libberry_client_uniffi.dylib>`), and skip
otherwise.

`2.2-W3-03` wiring in the app:

- `HubGraph` opens `BerryCoreClient.open(BerryCoreConfig.fromHub(...), dbPath)`
  for a paired hub (`filesDir/hubs/<hub>/core/state.sqlite3`), restores the
  SQLite state before the first live subscribe, flushes on background/trim/
  hub-swap and shuts the client down on close. Unpaired JVM/preview graphs
  (no token) keep the legacy in-memory transport so no native library loads.
- `sseEngine` is `CoreHubStream` over `BerryCoreStreamSource`; `sessionStore`
  is `CoreSessionStore` over `BerryCoreSessionSource`; `messageWindows` and
  the chat `ChatSessionApi` message plane are `CoreMessagesApi` over
  `BerryCoreMessagesSource` (wrapped by `CoreBackedChatSessionApi`).
- `HubGraph.openCoreTimeline` / `CoreTimelineSession` feeds the Rust W1-07
  `TimelinePresenterFfi` (`RenderItem[]` + strongly-typed `TimelinePatch` ops)
  into `ChatViewModel.coreTimelineRows` / `coreTimelineModel`.
- Remaining legacy `/api/...` routes ride `LegacyCompatRouter` onto
  `/api/v1/...`; the feature/hub-settings/voice/catalog/visibility/notice
  routes were migrated to direct v1 calls and deleted (`CompatRoutes.kt`,
  `CompatCatalogRoutes.kt`).

Build the Android native libraries (not committed) before assembling an APK:

```bash
export ANDROID_HOME="$HOME/android-sdk"
bash android/scripts/build-rust.sh            # arm64-v8a + x86_64
```

Run the FFI-backed JVM suites (builds the host library first):

```bash
bash android/scripts/test-rust-ffi.sh
```
