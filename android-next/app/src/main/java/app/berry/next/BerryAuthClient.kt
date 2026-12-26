package app.berry.next

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

data class BerryUser(val id: String, val username: String, val namespace: String)

data class BerryLoginResult(val accessToken: String, val user: BerryUser)

data class BerryMeResult(val scopes: String, val namespace: String?)

class BerryAuthException(val status: Int, val code: String?, message: String) : Exception(message)

/**
 * Account/password login + token validation against Berry Core REST (`/api/v1/auth/...`).
 * Zero extra dependencies: `HttpURLConnection` + Android's built-in `org.json`.
 * Blocking — call from `Dispatchers.IO`.
 */
object BerryAuthClient {
    private const val CONNECT_TIMEOUT_MS = 10_000
    private const val READ_TIMEOUT_MS = 20_000

    /** `POST /api/v1/auth/login` → `{accessToken, expiresAt?, user}`. */
    fun login(serverUrl: String, username: String, password: String): BerryLoginResult {
        val base = BerryConfig.normalizeHttpUrl(serverUrl)
        val body = JSONObject().put("username", username).put("password", password)
        val json = request("$base/api/v1/auth/login", method = "POST", token = null, body = body)
        val userObj = json.optJSONObject("user")
        val user = BerryUser(
            id = userObj?.optString("id").orEmpty(),
            username = userObj?.optString("username").orEmpty().ifEmpty { username },
            namespace = userObj?.optString("namespace").orEmpty(),
        )
        val token = json.optString("accessToken")
        if (token.isEmpty()) {
            throw BerryAuthException(0, "invalid_response", "登录响应缺少 accessToken")
        }
        return BerryLoginResult(accessToken = token, user = user)
    }

    /** `GET /api/v1/auth/me` — validates a token (`user: null` = static admin token). */
    fun me(serverUrl: String, token: String): BerryMeResult {
        val base = BerryConfig.normalizeHttpUrl(serverUrl)
        val json = request("$base/api/v1/auth/me", method = "GET", token = token, body = null)
        return BerryMeResult(
            scopes = json.optString("scopes", "client"),
            namespace = json.optString("namespace").ifEmpty { null },
        )
    }

    private fun request(url: String, method: String, token: String?, body: JSONObject?): JSONObject {
        val connection = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = CONNECT_TIMEOUT_MS
            readTimeout = READ_TIMEOUT_MS
            setRequestProperty("Accept", "application/json")
            if (!token.isNullOrEmpty()) setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
            }
        }
        try {
            if (body != null) {
                connection.outputStream.use { out ->
                    out.write(body.toString().toByteArray(Charsets.UTF_8))
                }
            }
            val status = connection.responseCode
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
            if (status !in 200..299) throw toError(status, text)
            if (text.isBlank()) return JSONObject()
            return runCatching { JSONObject(text) }.getOrElse {
                throw BerryAuthException(status, "invalid_response", "响应不是合法 JSON")
            }
        } finally {
            connection.disconnect()
        }
    }

    private fun toError(status: Int, text: String): BerryAuthException {
        val inner = runCatching { JSONObject(text).optJSONObject("error") }.getOrNull()
        val code = inner?.optString("code")?.ifEmpty { null }
        val message = inner?.optString("message")?.ifEmpty { null }
        return BerryAuthException(status, code, message ?: text.ifBlank { "HTTP $status" })
    }
}
