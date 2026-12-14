# OpenAI Realtime dictation on Android — decision record

Status: **OpenAI stays standard-only on Android.** This record captures what is
actually known about the OpenAI Realtime transcription protocol from this
repository's code and tests, and the gate that must be passed before `openai`
is added to the Android realtime whitelist. It is an internal decision record,
not user documentation.

Written during the web transcription adapter audit (P4 batch 1), which fixed
three boundary defects in the web WebRTC adapter. Nothing in that audit
verified the real upstream; every test cited below runs against mocks.

## Hub credential shape

The hub mints the credential; clients never see an provider credential.

- Web/native client: `POST /api/voice/transcription/realtime-credential` with
  `{ provider: 'openai', language? }` (`web/src/api/client.ts`,
  `fetchRealtimeTranscriptionToken`). the credential is single-take and short-lived.
- Hub upstream call (`hub/src/web/routes/voice.ts`,
  `createRealtimeTranscriptionToken`):
  `POST https://api.openai.com/v1/realtime/client_credential_exchange` with
  `Authorization: auth-header <hub OpenAI credential>` and body:
  - `expires_after: { anchor: 'created_at', seconds: 60 }`
  - `session.type: 'transcription'`
  - `session.audio.input.transcription.model: 'gpt-live-transcribe'`
    (`OPENAI_REALTIME_TRANSCRIPTION_MODEL`, `shared/src/voice.ts`)
  - `session.audio.input.transcription.delay: 'low'`
  - `session.audio.input.transcription.languages: [lang]` when a language was
    requested (`normalizeOpenAILanguage`: Chinese variants keep their region,
    everything else collapses to the primary subtag)
  - `session.audio.input.turn_detection: null` — no server VAD; the client
    decides when the take ends.
- The credential is read from the upstream short-lived credential endpoint and returned to the client as a single credential field.

## Web WebRTC path — what is evidenced, and by what

`web/src/hooks/realtimeTranscription.ts` (`startOpenAIRealtimeTranscription`)
is the only shipped consumer of the credential:

1. `getUserMedia` (echo cancel / noise suppression / AGC), `RTCPeerConnection`
   with an `oai-events` data channel, audio track added to the peer.
2. `POST https://api.openai.com/v1/realtime/calls` with
   `Authorization: auth-header <ephemeral credential>`, `Content-Type: application/sdp`,
   the offer SDP as body, 15 s abortable timeout.
3. The answer SDP from the response body is applied via
   `setRemoteDescription`; then the code waits for the data channel to open
   (10 s timeout) and fires `onConnected`.
4. `stop()` sends `input_audio_buffer.commit` on the data channel and waits
   (2.5 s) for the final transcript; `cancel()` tears down without a final.

Data-channel events consumed: `conversation.item.input_audio_transcription.delta`
(partial accumulation), `conversation.item.created` (item correlation),
`conversation.item.input_audio_transcription.completed` (final),
`conversation.item.input_audio_transcription.failed` and `error` (terminal
failure), plus peer `connectionstatechange` → `failed`/`closed` as disconnect.

Audit fixes (this change), all covered by mocked tests in
`web/src/hooks/realtimeTranscription.test.ts` and
`web/src/hooks/useRealtimeDictation.test.ts`:

- Completions are correlated: only a `completed` for the item the server
  created after our local `input_audio_buffer.commit` (observed via
  `conversation.item.created`), or — when no item id was observed — any
  `completed` arriving while a local commit is outstanding, ends the take.
  Unrelated completions (before any commit, or naming another item) are
  ignored.
- `conversation.item.input_audio_transcription.failed` now fails the take
  (previously silently dropped, which hung the session with the microphone
  live).
- An `AbortSignal` abort during `setRemoteDescription` rejects immediately and
  runs cleanup; it no longer leaks into the data-channel-open wait, whose
  abort listener never fires on an already-aborted signal.

Evidence quality: unit tests against stubbed `RTCPeerConnection`,
`fetch`, `getUserMedia` and data-channel events. They pin the client-side
contract (auth-header header, SDP body, event handling, cleanup, abort) and assert
nothing about the real OpenAI service. The WebRTC transport itself (ICE,
DTLS, actual upstream event payloads) is unverified by this repository.

## Android: current state

- `android/app/src/main/kotlin/app/berry/companion/feature/chat/composer/RealtimeDictation.kt`
  keeps `PRODUCTION_REALTIME_PROVIDERS = setOf("deepgram", "elevenlabs")`;
  `availableDictationProviders` therefore strips `openai` down to its
  `standard` mode.
- Android OpenAI dictation today is standard-only: recorded audio is uploaded
  through the hub's `/api/voice/transcription`, which proxies to
  `{baseUrl}/audio/transcriptions`.
- `Navigation.kt` wires `DeepgramRealtimeDictationEngine`
  (`ProductionRealtimeDictationEngine`); no OpenAI realtime adapter exists.
- This audit changed no Android file. `RealtimeDictation.kt`, `Navigation.kt`
  and the whitelist are intentionally untouched.

## Unverified WebSocket candidate

The web path proves the WebRTC/SDP flavor only. The WebSocket flavor an
Android adapter would need is unverified end to end:

- WS handshake with the hub-minted credential: authentication is expected to
  travel as an HTTP header (not Deepgram's `auth-header` subprotocol); whether the
  `client_credential_exchange` credential is accepted on `wss://` connect at all is
  unproven.
- Audio contract: `input_audio_buffer.append` with base64 audio, and a
  nonempty buffer before `input_audio_buffer.commit`. The upstream Realtime
  schema specifies 24 kHz for PCM; Android's existing capture is 16 kHz
  (`StreamingAudioSource`), so it is not a drop-in — capture-rate change or
  resampling must be proven.
- Session readiness: which event marks the session ready for audio is
  unverified (the web path relies on the data channel opening, which says
  nothing about a WS session being transcription-ready).
- `session.update`: whether a WS transcription session needs one (the hub
  already pins the session shape inside the credential, but that is
  credential-specific) is unverified.
- Session/intent semantics for a transcription-only session are unverified.

None of these were exercised by this audit; the web WebRTC path does not
establish WebSocket compatibility.

## Real-device conditions for verification

A verification run needs all of:

1. A hub with an OpenAI transcription credential configured (the provider must
   appear in the hub's advertised provider list with a realtime mode) and
   egress from the verifying client to the OpenAI realtime endpoint.
2. A physical Android device (or emulator with a working microphone) running
   a debug build with an instrumented OpenAI realtime spike — capture, WS
   transport, and event logging.
3. Captured traces of one full take: credential fetch → WS connect → readiness →
   appended audio → `commit` → `delta`… → `completed` (with the item id) plus
   at least one observed `failed`/`error` path and one abort mid-handshake.

## Release gate for enabling OpenAI realtime on Android

`openai` may be added to `PRODUCTION_REALTIME_PROVIDERS` only when every item
below is done, each with evidence committed to the repository:

1. **Protocol proof.** Real-device traces (per "Real-device conditions") of
   the WS handshake with a hub-minted credential, session readiness, and the
   delta→completed flow, plus the error paths. Mocked tests do not satisfy
   this item.
2. **Audio contract.** 24 kHz PCM (capture or verified resampling) with
   base64 `input_audio_buffer.append`, nonempty-buffer-before-commit enforced,
   and stop bounded by the same short stop timeout the other adapters use.
3. **Adapter with the audited boundaries.** The Android adapter must mirror
   the web rules fixed in this audit: completions correlated by item id /
   local commit (unrelated completions ignored), transcription `failed` is
   terminal, and an abort during handshake tears capture/transport down
   immediately. Unit tests over a fake WS transport and fake audio source must
   cover those three boundaries.
4. **Wiring without scope creep.** `RealtimeDictation`/`Navigation` keep their
   current construction pattern; Android settings surfaces and the standard
   path are unchanged (settings changes get their own task).
5. **Record update.** This file is updated (or superseded) with what was
   actually observed, and the OpenAI entry in the whitelist cites it.

Until then: Android stays standard-only for OpenAI, and the web adapter's
mock-verified contract above is the reference for any future spike.
