# contracts/ — Berry 2.2 transitional conformance contracts for native clients

This directory is the **transitional, TS-free contract bundle** extracted for
Android during `2.2-W3-03` so the Android Gradle build and JVM test suites no
longer depend on the retiring `shared/` tree (`2.2-W3-04` deletes `shared/`):

- `fixtures/` — wire/chat/pagination/sse/push golden fixtures (copied from
  `shared/fixtures/`; `contracts/fixtures` keeps `shared/fixtures`'s former
  parent layout so tests that resolve `../src/*.fixtures.json` work).
- `src/` — the JSON fixtures that historically lived beside their TS owner
  (`sessionJobs.fixtures.json`, `agentDirectory.fixtures.json`,
  `range.fixtures.json`, `timeline.fixtures.json`) plus the tool-semantics
  catalogue (`toolSemantics.v1.json`) consumed as a JVM resource.
- `tokens/berry-tokens.json`, `icons/berry-icons.json` — design-token and icon
  parity inputs for the Android theme/icon parity tests.

Android Gradle modules (`:core:protocol`, `:core:data`, `:app`) read these
paths; nothing under `android/` reads `shared/` at build/test time. Web/iOS
continue to read `shared/` until `2.2-W3-04` retires it.

Two optional fixture-generator scripts (`android/scripts/voice-context-golden.ts`
and `voice-personality-golden.ts`) still import `shared/src/` because they
generate golden JSON from the TS reference; they are not part of the Gradle
build or any test run and retire together with `shared/` in `2.2-W3-04`.
