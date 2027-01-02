package app.berry.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class StorageAuthorizationGuideTest {
    @Test
    fun platformSelectsTheRightOsGuidance() {
        val mac = AuthorizationGuide.forPermissionDenied("darwin-arm64", "/opt/private cannot be listed: Permission denied")
        assertEquals(AuthorizationGuideKind.MACOS_FULL_DISK_ACCESS, mac.kind)
        assertEquals("/opt/private", mac.path)
        assertNull(mac.manualCommand)

        val linux = AuthorizationGuide.forPermissionDenied(
            "linux-x64",
            "/srv/data cannot be listed: Permission denied (os error 13)",
        )
        assertEquals(AuthorizationGuideKind.LINUX_TERMINAL, linux.kind)
        assertEquals("/srv/data", linux.path)
        assertEquals("ls -ld '/srv/data'", linux.manualCommand)
        assertFalse(linux.manualCommand!!.contains("sudo"))

        val windows = AuthorizationGuide.forPermissionDenied("win32", "C:\\Secret cannot be listed: Access is denied.")
        assertEquals(AuthorizationGuideKind.WINDOWS_UAC, windows.kind)
        assertEquals("C:\\Secret", windows.path)
        assertTrue(windows.requiresElevation)

        val guided = AuthorizationGuide.forPermissionDenied(
            platform = null,
            message = "C:\\Secret cannot be listed: Access is denied.",
            path = "C:\\Secret",
            guidance = "windows_uac",
            osCode = "ERROR_ACCESS_DENIED",
            requiresElevation = true,
        )
        assertEquals(AuthorizationGuideKind.WINDOWS_UAC, guided.kind)
        assertEquals("ERROR_ACCESS_DENIED", guided.osCode)
        assertTrue(guided.requiresElevation)

        val unknown = AuthorizationGuide.forPermissionDenied(null, "refused")
        assertEquals(AuthorizationGuideKind.GENERIC_PERMISSION, unknown.kind)
    }

    @Test
    fun protectedCredentialPathsAreNotOSPermissionGuidance() {
        val guide = AuthorizationGuide.forPermissionDenied(
            "linux-x64",
            "/home/me/.ssh is in a protected credential/sensitive location",
        )
        assertEquals(AuthorizationGuideKind.PROTECTED_CREDENTIAL_PATH, guide.kind)
        assertEquals("/home/me/.ssh", guide.path)
        assertNull(guide.manualCommand)
    }

    @Test
    fun localAndroidSaveFailurePointsAtSaf() {
        val guide = AuthorizationGuide.forAndroidDownloadFailure()
        assertEquals(AuthorizationGuideKind.ANDROID_DOWNLOAD_SAF, guide.kind)
    }

    @Test
    fun permissionDenialParsesLegacyAndV1ErrorBodies() {
        val legacy = PermissionDenial.parse(
            """{"code":"permission_denied","error":"/etc/something cannot be listed: Permission denied","message":"/etc/something cannot be listed: Permission denied"}""",
        )
        assertNotNull(legacy)
        assertEquals(PermissionDenial.CODE, legacy.code)
        assertEquals("/etc/something", legacy.path)

        val v1 = PermissionDenial.parse(
            """{"error":{"code":"permission_denied","message":"/srv/a cannot be listed: Permission denied (os error 13)","path":"/srv/a","osCode":"EACCES"}}""",
        )
        assertNotNull(v1)
        assertEquals("/srv/a", v1.path)
        assertEquals("EACCES", v1.osCode)

        val win = PermissionDenial.parse(
            """{"error":{"code":"permission_denied","message":"C:\\Secret cannot be listed: Access is denied.","path":"C:\\Secret","osCode":"ERROR_ACCESS_DENIED","guidance":"windows_uac","requiresElevation":true}}""",
        )
        assertNotNull(win)
        assertEquals("ERROR_ACCESS_DENIED", win.osCode)
        assertEquals("windows_uac", win.guidance)
        assertTrue(win.requiresElevation)

        assertNull(PermissionDenial.parse("""{"code":"local_not_found","message":"gone"}"""))
        assertNull(PermissionDenial.parse("not json"))
    }

    @Test
    fun pathExtractionAndQuotingHandleSpacesAndQuotes() {
        assertEquals("/a b/c", PermissionDenial.pathOf("/a b/c cannot be read: Permission denied"))
        assertEquals("/a'b", PermissionDenial.pathOf("/a'b is in a protected credential/sensitive location"))
        assertEquals("ls -ld '/tmp/a'\\''b'", AuthorizationGuide.linuxDiagnosticCommand("/tmp/a'b"))
        assertTrue(AuthorizationGuide.linuxDiagnosticCommand(null).startsWith("ls -ld"))
    }
}
