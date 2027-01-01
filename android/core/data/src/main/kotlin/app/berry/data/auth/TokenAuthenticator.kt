package app.berry.data.auth

import app.berry.protocol.wire.AuthResponse
import app.berry.protocol.wire.BerryJson
import java.io.IOException
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import okhttp3.Authenticator
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.Route

/**
 * Silent re-auth for one hub (`docs/api/client-contract/auth.md#silent-re-auth-401-handling`).
 *
 * On the Rust hub the durable secret is an opaque bearer token (static admin
 * token or a user token): the "exchange" verifies it with
 * `GET /api/v1/auth/me` (no `POST /api/auth` exists on v1) and the token
 * itself is what requests carry. Legacy JWT entries (jwt ≠ access token) keep
 * their 4-hour expiry and are refreshed through the same v1 verification.
 * As an OkHttp [Authenticator] this reacts to any middleware 401 by
 * re-exchanging the stored credential and retrying the request **exactly
 * once**. The refresh is single-flighted through a [Mutex]:
 *
 * - If, once inside the lock, the current JWT already differs from the one the
 *   failed request carried, another caller refreshed meanwhile — retry with
 *   the current JWT, no extra exchange.
 * - Otherwise exchange synchronously (we are on an OkHttp worker thread),
 *   persist the new JWT into the [CredentialStore], and retry.
 * - A response that already has a [Response.priorResponse] is the retry
 *   itself failing again → give up and emit [AuthTerminalReason.RETRY_EXHAUSTED].
 * - The exchange body carries whichever durable secret the entry has — the
 *   access token or, for passkey sign-ins, the passkey session — so the same
 *   loop serves both sign-in paths.
 * - A 401 from `POST /api/auth` means that secret was rotated/revoked →
 *   emit [AuthTerminalReason.ACCESS_TOKEN_REJECTED] (access token) or
 *   [AuthTerminalReason.PASSKEY_SESSION_INVALID] (`passkey_session_invalid`),
 *   both asking the user to sign in again; the rejected secret is remembered
 *   so concurrent/subsequent failures don't storm the endpoint (a new pairing
 *   or passkey sign-in storing a *different* secret clears the block).
 * - Transient exchange failures (I/O, 5xx) fail the call without a terminal
 *   event: the original 401 surfaces and the caller may retry later.
 *
 * [ensureFreshToken] is the proactive path: SSE connects authenticate once at
 * connect time, so the engine calls it pre-connect to avoid streaming on a
 * token that dies mid-stream.
 */
class TokenAuthenticator(
    hubUrl: String,
    private val credentialStore: CredentialStore,
    /** Undecorated client (no [AuthInterceptor]/authenticator) for `POST /api/auth`. */
    private val authClient: OkHttpClient,
    private val authEvents: AuthEvents? = null,
    private val nowMs: () -> Long = System::currentTimeMillis,
) : Authenticator {

    private val hubUrl: String = HubUrls.normalize(hubUrl) ?: hubUrl
    private val authUrl = this.hubUrl.toHttpUrl().newBuilder()
        .addPathSegment("api").addPathSegment("auth").build()
    private val meUrl = this.hubUrl.toHttpUrl().newBuilder()
        .addPathSegment("api").addPathSegment("v1").addPathSegment("auth").addPathSegment("me").build()

    private val mutex = Mutex()

    @Volatile
    private var cachedJwt: String? = null

    /** Durable secret (access token or passkey session) the hub already refused. */
    @Volatile
    private var rejectedSecret: String? = null

    /** The JWT requests should carry right now (memory first, then store). */
    fun currentJwt(): String? {
        cachedJwt?.let { return it }
        val stored = try {
            credentialStore.get(hubUrl)?.jwt
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
        if (stored != null) cachedJwt = stored
        return stored
    }

    /** Drops the in-memory JWT (sign-out / credential deletion). */
    fun clearCachedJwt() {
        cachedJwt = null
    }

    override fun authenticate(route: Route?, response: Response): Request? {
        if (response.priorResponse != null) {
            // Second 401 for this call: the freshly-exchanged JWT was rejected too.
            authEvents?.onAuthTerminal(hubUrl, AuthTerminalReason.RETRY_EXHAUSTED)
            return null
        }
        val failedJwt = response.request.header("Authorization")
            ?.removePrefix("Bearer ")?.trim()
        val fresh = runBlocking { refresh(failedJwt) } ?: return null
        return response.request.newBuilder()
            .header("Authorization", "Bearer $fresh")
            .build()
    }

    /**
     * Proactively refreshes when the JWT is missing, undecodable, or expires
     * within [FRESH_WINDOW_MS] (10 min). Returns the JWT to use, or null when
     * refresh is impossible right now.
     */
    suspend fun ensureFreshToken(): String? {
        val fresh = currentJwt()?.takeIf { !isStale(it) || isOpaqueBearer(it) }
        // An opaque Rust-hub bearer with an unknown owner identity still goes
        // through the /me probe once so the owner gate has a value to read.
        if (fresh != null && !needsOwnerProbe(fresh)) return fresh
        return withContext(Dispatchers.IO) {
            mutex.withLock {
                val again = currentJwt()?.takeIf { !isStale(it) || isOpaqueBearer(it) }
                if (again != null && !needsOwnerProbe(again)) again else exchangeLocked()
            }
        }
    }

    /**
     * Whether the caller is the hub owner for owner-only UI gates: the
     * persisted identity from `/api/v1/auth/me` first, the legacy JWT `ns`
     * claim otherwise (fail-closed). The endpoints' own 403 stays the real
     * enforcement.
     */
    fun isOwnerNamespace(): Boolean {
        val stored = try {
            credentialStore.get(hubUrl)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
        stored?.owner?.let { return it }
        return JwtPeek.peek(currentJwt().orEmpty())?.ns == "default"
    }

    private fun needsOwnerProbe(token: String): Boolean {
        if (!isOpaqueBearer(token)) return false
        val stored = try {
            credentialStore.get(hubUrl)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            return false
        }
        return stored?.owner == null
    }

    /**
     * A Rust hub token is the durable access token itself (opaque, no JWT
     * exp claim): it does not expire proactively — a 401 drives the refresh.
     */
    private fun isOpaqueBearer(jwt: String): Boolean {
        val stored = try {
            credentialStore.get(hubUrl)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
        return stored?.accessToken != null && stored.accessToken == jwt
    }

    private fun isStale(jwt: String): Boolean {
        // Undecodable/exp-less tokens count as stale: refresh rather than let
        // the (4h-lived per contract) token die mid-use.
        val expiresAtMs = JwtPeek.expiresAtMs(jwt) ?: return true
        return expiresAtMs - nowMs() < FRESH_WINDOW_MS
    }

    private suspend fun refresh(failedJwt: String?): String? = mutex.withLock {
        val current = currentJwt()
        if (current != null && current != failedJwt) current else exchangeLocked()
    }

    /** Blocking `POST /api/auth`; call only while holding [mutex], off the main thread. */
    private fun exchangeLocked(): String? {
        val credentials = try {
            credentialStore.get(hubUrl)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // Transient Keystore / encrypted-storage error: do not crash OkHttp or
            // falsely emit MISSING_CREDENTIALS and sign the user out.
            return null
        } ?: run {
            authEvents?.onAuthTerminal(hubUrl, AuthTerminalReason.MISSING_CREDENTIALS)
            return null
        }
        val authRequest = credentials.authRequest ?: run {
            authEvents?.onAuthTerminal(hubUrl, AuthTerminalReason.MISSING_CREDENTIALS)
            return null
        }
        if (credentials.secret == rejectedSecret) return null

        val accessToken = credentials.accessToken
        if (accessToken != null) {
            // Rust hub: the pairing token is the bearer — verify it against
            // `GET /api/v1/auth/me`; a 200 keeps the token itself.
            val response = try {
                authClient.newCall(
                    Request.Builder()
                        .url(meUrl)
                        .header("Authorization", "Bearer $accessToken")
                        .get()
                        .build()
                ).execute()
            } catch (_: IOException) {
                return null // transient: no terminal event
            }
            response.use {
                val text = it.body?.string().orEmpty()
                if (it.code == 401) {
                    rejectedSecret = credentials.secret
                    authEvents?.onAuthTerminal(hubUrl, terminalReason(credentials))
                    return null
                }
                if (!it.isSuccessful) return null // transient (5xx): no terminal event
                val me = try {
                    BerryJson.decodeFromString<AuthMeResponse>(text)
                } catch (_: Exception) {
                    return null
                }
                val token = authResponseFromMe(accessToken, me).token
                val owner = me.scopes == "admin" ||
                    me.user == null && me.scopes != "client" ||
                    me.namespace == "default" ||
                    me.user?.namespace == "default"
                rejectedSecret = null
                persistToken(credentials, token, owner = owner)
                return token
            }
        }
        // Passkey session (legacy hub flow; the v1 hub has no passkeys and
        // answers 404/410 here — terminal, the user signs in again).
        val body = BerryJson.encodeToString(authRequest).toRequestBody(JSON_MEDIA_TYPE)
        val response = try {
            authClient.newCall(Request.Builder().url(authUrl).post(body).build()).execute()
        } catch (_: IOException) {
            return null // transient: no terminal event
        }
        response.use {
            val text = it.body?.string().orEmpty()
            if (it.code == 401 || it.code == 404 || it.code == 410 || it.code == 501) {
                rejectedSecret = credentials.secret
                authEvents?.onAuthTerminal(hubUrl, terminalReason(credentials))
                return null
            }
            if (!it.isSuccessful) return null // transient (5xx): no terminal event
            val auth = try {
                BerryJson.decodeFromString<AuthResponse>(text)
            } catch (_: Exception) {
                return null
            }
            rejectedSecret = null
            persistToken(credentials, auth.token)
            return auth.token
        }
    }

    private fun persistToken(credentials: HubCredentials, token: String, owner: Boolean? = null) {
        try {
            credentialStore.set(
                credentials.copy(
                    jwt = token,
                    jwtObtainedAtMs = nowMs(),
                    owner = owner ?: credentials.owner,
                )
            )
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // Keep the fresh token in memory even when persistent storage fails transiently.
        }
        cachedJwt = token
    }

    /**
     * `passkey_session_invalid` (or any `/api/auth` 401 on a passkey-only
     * entry) means the passkey was deleted, its `CLI_API_TOKEN` rotated, or
     * the session expired → sign in again; the access-token path keeps its
     * historical reason (re-pair).
     */
    private fun terminalReason(credentials: HubCredentials): AuthTerminalReason =
        if (credentials.passkeyOnly) {
            AuthTerminalReason.PASSKEY_SESSION_INVALID
        } else {
            AuthTerminalReason.ACCESS_TOKEN_REJECTED
        }

    companion object {
        /** Refresh proactively when less than this much lifetime remains. */
        const val FRESH_WINDOW_MS: Long = 10 * 60 * 1000
        private val JSON_MEDIA_TYPE = "application/json".toMediaType()
    }
}
