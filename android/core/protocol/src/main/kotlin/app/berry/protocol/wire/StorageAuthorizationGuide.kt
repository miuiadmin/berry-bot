package app.berry.protocol.wire

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * What the client can tell a person about an OS-level refusal on a machine
 * (`2.2-W0-09` P8: `permission_denied{path, osCode}` → authorization guide).
 * The app never executes remote sudo/polkit; it only points at the machine's
 * own OS boundary.
 */
enum class AuthorizationGuideKind {
    /** The path is on the credential-exfiltration blacklist (`.ssh`, `*.credentials.env`, …). */
    PROTECTED_CREDENTIAL_PATH,
    /** macOS: TCC Full Disk Access / Files-and-Folders in System Settings. */
    MACOS_FULL_DISK_ACCESS,
    /** Linux: run the diagnostic in the machine's terminal (headless hosts have no remote privilege RPC). */
    LINUX_TERMINAL,
    /** Windows: UAC / ACL ownership and permissions. */
    WINDOWS_UAC,
    /** Unknown platform: OS permission refused, ask the machine's owner. */
    GENERIC_PERMISSION,
    /** Android local save failed: re-pick a Storage Access Framework destination / check app storage. */
    ANDROID_DOWNLOAD_SAF,
}

/**
 * One piece of authorization guidance. [path] is the refused path when the
 * error carried one; [manualCommand] is only a read-only diagnostic command a
 * person runs on the machine's own terminal (never sent by the app).
 */
data class AuthorizationGuide(
    val kind: AuthorizationGuideKind,
    val path: String? = null,
    val manualCommand: String? = null,
    val rawMessage: String? = null,
    val osCode: String? = null,
    val requiresElevation: Boolean = false,
) {
    companion object {
        const val CREDENTIAL_MARKER = "protected credential/sensitive location"
        const val CANNOT_MARKER = " cannot be "

        fun forPermissionDenied(
            platform: String?,
            message: String?,
            path: String? = null,
            guidance: String? = null,
            osCode: String? = null,
            requiresElevation: Boolean = false,
        ): AuthorizationGuide {
            val platformKey = platform?.trim()?.lowercase().orEmpty()
            val resolvedPath = path?.trim()?.takeIf { it.isNotEmpty() }
                ?: PermissionDenial.pathOf(message)
            val credential = message?.contains(CREDENTIAL_MARKER, ignoreCase = true) == true
            val fromServer = kindFromGuidance(guidance)
            val kind = when {
                credential -> AuthorizationGuideKind.PROTECTED_CREDENTIAL_PATH
                fromServer != null -> fromServer
                platformKey.startsWith("darwin") ||
                    platformKey.startsWith("mac") ||
                    platformKey.startsWith("osx") -> AuthorizationGuideKind.MACOS_FULL_DISK_ACCESS
                platformKey.startsWith("linux") -> AuthorizationGuideKind.LINUX_TERMINAL
                platformKey.startsWith("win") -> AuthorizationGuideKind.WINDOWS_UAC
                else -> AuthorizationGuideKind.GENERIC_PERMISSION
            }
            return AuthorizationGuide(
                kind = kind,
                path = resolvedPath,
                manualCommand = if (kind == AuthorizationGuideKind.LINUX_TERMINAL) {
                    linuxDiagnosticCommand(resolvedPath)
                } else {
                    null
                },
                rawMessage = message?.trim()?.takeIf { it.isNotEmpty() },
                osCode = osCode?.trim()?.takeIf { it.isNotEmpty() },
                requiresElevation = requiresElevation || kind == AuthorizationGuideKind.WINDOWS_UAC,
            )
        }

        private fun kindFromGuidance(guidance: String?): AuthorizationGuideKind? =
            when (guidance?.trim()?.lowercase()) {
                "protected_credential_path" -> AuthorizationGuideKind.PROTECTED_CREDENTIAL_PATH
                "macos_full_disk_access" -> AuthorizationGuideKind.MACOS_FULL_DISK_ACCESS
                "linux_terminal" -> AuthorizationGuideKind.LINUX_TERMINAL
                "windows_uac" -> AuthorizationGuideKind.WINDOWS_UAC
                "generic_permission" -> AuthorizationGuideKind.GENERIC_PERMISSION
                else -> null
            }

        /** Local Android save failure (SAF stream refused / revoked / storage full). */
        fun forAndroidDownloadFailure(): AuthorizationGuide =
            AuthorizationGuide(AuthorizationGuideKind.ANDROID_DOWNLOAD_SAF)

        /** Read-only terminal diagnostic for a refused Linux path; never includes a privilege escalation call. */
        fun linuxDiagnosticCommand(path: String?): String =
            if (path.isNullOrBlank()) "ls -ld <path>" else "ls -ld ${shellQuote(path)}"

        private fun shellQuote(path: String): String =
            "'" + path.replace("'", "'\\''") + "'"
    }
}

/** Parsed `permission_denied` detail from an RPC / REST error body. */
data class PermissionDenial(
    val code: String,
    val message: String,
    val path: String? = null,
    val osCode: String? = null,
    val guidance: String? = null,
    val requiresElevation: Boolean = false,
) {
    companion object {
        const val CODE = "permission_denied"

        fun pathOf(message: String?): String? {
            val text = message?.trim() ?: return null
            if (text.isEmpty()) return null
            val cut = listOf(AuthorizationGuide.CANNOT_MARKER, " is in a protected")
                .mapNotNull { marker -> text.indexOf(marker).takeIf { it > 0 } }
                .minOrNull()
                ?: return null
            return text.substring(0, cut).trim().trim('"').takeIf { it.isNotEmpty() }
        }

        /**
         * Parse a hub error body: legacy `{code,error,message,path,osCode}`,
         * v1 `{error:{code,message,path,osCode}}`, or a `/api/v1` RPC error.
         * Returns null unless the body names `permission_denied`.
         */
        fun parse(body: String?): PermissionDenial? {
            if (body.isNullOrBlank()) return null
            val root = runCatching { Json.parseToJsonElement(body) }.getOrNull() as? JsonObject
                ?: return null
            val nested = (root["error"] as? JsonObject)
            val inner = nested ?: root
            val code = (inner["code"] as? JsonPrimitive)?.contentOrNull
                ?: (nested?.get("code") as? JsonPrimitive)?.contentOrNull
                ?: (root["code"] as? JsonPrimitive)?.contentOrNull
                ?: (nested?.get("message") as? JsonPrimitive)?.contentOrNull?.let { message ->
                    if (message.contains("Permission denied", ignoreCase = true)) CODE else null
                }
            if (code != CODE) return null
            val message = (inner["message"] as? JsonPrimitive)?.contentOrNull
                ?: (nested?.get("message") as? JsonPrimitive)?.contentOrNull
                ?: (root["message"] as? JsonPrimitive)?.contentOrNull
                ?: (root["error"] as? JsonPrimitive)?.contentOrNull
                ?: CODE
            val path = (inner["path"] as? JsonPrimitive)?.contentOrNull
                ?: (root["path"] as? JsonPrimitive)?.contentOrNull
                ?: pathOf(message)
            val osCode = (inner["osCode"] as? JsonPrimitive)?.contentOrNull
                ?: (inner["os_code"] as? JsonPrimitive)?.contentOrNull
                ?: (root["osCode"] as? JsonPrimitive)?.contentOrNull
            val guidance = (inner["guidance"] as? JsonPrimitive)?.contentOrNull
                ?: (root["guidance"] as? JsonPrimitive)?.contentOrNull
            val requiresElevation = listOf(
                inner["requiresElevation"],
                inner["requires_elevation"],
                root["requiresElevation"],
            ).any { (it as? JsonPrimitive)?.contentOrNull == "true" }
            return PermissionDenial(code, message, path, osCode, guidance, requiresElevation)
        }
    }
}
