package app.berry.companion.feature.settings

import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.core.content.FileProvider
import java.io.File

/**
 * Handing a downloaded APK to Android's own installer — the last step of the
 * update flow, and the only one this app cannot do itself.
 *
 * The file goes out as a `content://` URI from this app's update [FileProvider]
 * (`cache/updates/`, authority `${applicationId}.updates`) with a read grant
 * for the installer only: a `file://` URI would be refused outright since
 * targetSdk 24. Two things can stop the handoff before the installer draws, and
 * both are answered rather than swallowed: the device has this app's "install
 * unknown apps" switch off ([InstallLaunch.UnknownSourcesBlocked], the page
 * offers the system screen that turns it on), or no activity claims the
 * package-archive type at all ([InstallLaunch.NoInstaller]).
 */

/** Where the package-archive type lives; the installer is what claims it. */
const val APK_MIME_TYPE: String = "application/vnd.android.package-archive"

/** How the handoff ended, as the page has to draw it. */
sealed interface InstallLaunch {
    /** The system installer opened; whether the user goes through with it is theirs to decide. */
    data object Started : InstallLaunch

    /** This app may not install packages yet — "unknown sources" is off for it. */
    data object UnknownSourcesBlocked : InstallLaunch

    /** Nothing on this device can install a package. */
    data object NoInstaller : InstallLaunch
}

/** The two system interactions the update panel needs. */
interface UpdateInstaller {
    /** Hands [apk] to the system installer. */
    fun install(apk: File): InstallLaunch

    /**
     * Opens this app's "install unknown apps" screen; false when the device has
     * no such screen (an OEM build without the permission page).
     */
    fun openUnknownSourcesSettings(): Boolean
}

/**
 * The settings screens「允许安装未知应用」may live on, in the order to try them. Split out of
 * [SystemUpdateInstaller] so a JVM test can pin the order (ColorOS has no page for the first one).
 */
internal fun unknownSourcesIntents(packageName: String): List<Intent> {
    val packageUri = Uri.parse("package:$packageName")
    return listOf(
        Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, packageUri),
        // ColorOS / Realme UI 的「安装未知应用」页面：没有 AOSP 的那个 Action，但设置里常有这个 Activity。
        Intent().setComponent(
            ComponentName("com.android.settings", "com.android.settings.Settings\$AppInstallSettingsActivity")
        ).putExtra("packageName", packageName),
        Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES),
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, packageUri),
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)),
        Intent(Settings.ACTION_MANAGE_APPLICATIONS_SETTINGS),
    ).onEach { it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
}

/** The real one: [FileProvider] grant out, package manager answer back. */
class SystemUpdateInstaller(private val context: Context) : UpdateInstaller {

    override fun install(apk: File): InstallLaunch {
        // API 26+ (minSdk): the per-app switch that `REQUEST_INSTALL_PACKAGES` gates.
        if (!context.packageManager.canRequestPackageInstalls()) return InstallLaunch.UnknownSourcesBlocked
        if (!apk.isFile || apk.length() <= 0L) return InstallLaunch.NoInstaller
        val uri = try {
            FileProvider.getUriForFile(context, authority(), apk)
        } catch (_: IllegalArgumentException) {
            // The file is outside the provider's paths — nothing installable to hand over.
            return InstallLaunch.NoInstaller
        }
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, APK_MIME_TYPE)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return try {
            context.startActivity(intent)
            InstallLaunch.Started
        } catch (_: ActivityNotFoundException) {
            InstallLaunch.NoInstaller
        } catch (_: SecurityException) {
            InstallLaunch.NoInstaller
        }
    }

    override fun openUnknownSourcesSettings(): Boolean {
        for (intent in unknownSourcesCandidates()) {
            if (startActivitySafely(intent)) return true
        }
        return false
    }

    /**
     * Where「允许安装未知应用」could live, most specific first:
     *
     *  1. this app's own switch (`ACTION_MANAGE_UNKNOWN_APP_SOURCES` + package) — the AOSP page;
     *  2. the same screen without a package: the list of apps that can install, for OEMs that only ship that one;
     *  3. this app's system info page (`ACTION_APPLICATION_DETAILS_SETTINGS`) — ColorOS / OriginOS / HyperOS keep
     *     「安装未知应用」 inside it, and the page always exists;
     *  4. the app-list settings page, as a last resort.
     *
     * ColorOS 17 has no activity for (1): the first version caught that and returned false, so the notice on the
     * update panel was a dead tap with no way to grant the permission anywhere (2026-12-19).
     */
    private fun unknownSourcesCandidates(): List<Intent> = unknownSourcesIntents(context.packageName)

    private fun startActivitySafely(intent: Intent): Boolean = try {
        context.startActivity(intent)
        true
    } catch (_: ActivityNotFoundException) {
        false
    } catch (_: SecurityException) {
        false
    }

    /** The provider declared in the manifest for `cache/updates/`. */
    private fun authority(): String = "${context.packageName}.updates"
}
