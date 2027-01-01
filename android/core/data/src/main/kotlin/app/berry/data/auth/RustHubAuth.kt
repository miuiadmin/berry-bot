package app.berry.data.auth

import app.berry.protocol.wire.AuthResponse
import app.berry.protocol.wire.AuthUser
import kotlinx.serialization.Serializable

/**
 * Legacy `AuthResponse` projection of the Rust hub's `GET /api/v1/auth/me`
 * (Berry 2.2 `2.2-W3-03`).
 *
 * The Rust hub issues opaque bearer tokens (static admin token or a user
 * token from `POST /api/v1/auth/login`); there is no `POST /api/auth`
 * exchange any more. Pairing stores the pasted token as the durable access
 * token and `GET /api/v1/auth/me` both verifies it and names the caller:
 *
 * - static admin token → `{user: null, scopes: "admin"}` → the legacy admin
 *   user (id 0, username `admin`);
 * - user token → `{user: {id, username, namespace}, scopes: "client"}` → the
 *   legacy user with the same stable FNV-1a id the web core-bridge projects
 *   (`web/src/core-bridge/auth.ts` `fnv1a32`).
 */
@Serializable
internal data class AuthMeUser(
    val id: String = "",
    val username: String = "",
    val namespace: String = "",
)

@Serializable
internal data class AuthMeResponse(
    val user: AuthMeUser? = null,
    val scopes: String = "",
    val namespace: String? = null,
)

/** `GET /api/v1/auth/me` JSON → legacy `AuthResponse` carrying [token] as the bearer. */
internal fun authResponseFromMe(token: String, me: AuthMeResponse): AuthResponse {
    val user = me.user
    val legacyUser = if (user == null) {
        AuthUser(id = 0L, username = "admin", firstName = "admin")
    } else {
        val username = user.username.ifEmpty { "user" }
        val idStr = user.id.ifEmpty { username }
        AuthUser(id = fnv1a32(idStr), username = username, firstName = username)
    }
    return AuthResponse(token = token, user = legacyUser)
}

/** Stable non-negative 32-bit FNV-1a (the web core-bridge's legacy user id). */
internal fun fnv1a32(value: String): Long {
    var hash = 0x811c9dc5L
    for (char in value) {
        hash = hash xor char.code.toLong()
        hash = (hash * 0x01000193L) and 0xFFFFFFFFL
    }
    return hash
}
