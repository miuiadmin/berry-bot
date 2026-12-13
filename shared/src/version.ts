/** Bump when CLI↔Server REST/Socket API changes in a breaking way. */
export const PROTOCOL_VERSION = 1

/**
 * Berry Bot Hub ↔ Runner ↔ Client API compatibility contract version.
 * Independent of the unified app release version (`APP_VERSION`): increments
 * only on breaking HTTP/SSE/RPC API contract changes.
 */
export const API_VERSION = 1

/** Response header advertising the Hub's API contract version. */
export const API_VERSION_HEADER = 'X-Berry-Api-Version'
