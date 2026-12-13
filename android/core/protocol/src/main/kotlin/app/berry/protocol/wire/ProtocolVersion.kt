package app.berry.protocol.wire

/**
 * Hub protocol schema version this client is built against.
 *
 * Bumped only when the hub wire contract (`docs/api/client-contract/`) makes an
 * incompatible change. Conformance fixtures under `shared/fixtures/` are
 * generated against a specific version; a mismatch turns the protocol test
 * suite red before any UI code is touched.
 */
const val SUPPORTED_PROTOCOL_VERSION: Int = 1

/**
 * Berry Bot Hub ↔ Runner ↔ Client API compatibility contract version (`API_VERSION`).
 * Independent of the unified app release version (`0.1.0`): increments only on
 * breaking HTTP / SSE / RPC contract changes.
 */
const val SUPPORTED_API_VERSION: Int = 1
