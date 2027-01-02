package app.berry.companion.feature.settings

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import app.berry.companion.R
import app.berry.companion.ui.components.Text
import app.berry.companion.ui.theme.berryTokens
import app.berry.protocol.wire.AuthorizationGuide
import app.berry.protocol.wire.AuthorizationGuideKind

/**
 * OS-level authorization guidance card (`2.2-W0-09` P8 / W0-11). The app
 * renders what the machine's OS refused — a TCC, ACL, credential-blacklist
 * or SAF refusal — as steps a person can take on that machine; it never sends
 * a remote privilege-escalation command.
 */
@Composable
fun AuthorizationGuideCard(
    guide: AuthorizationGuide,
    modifier: Modifier = Modifier,
) {
    val title = when (guide.kind) {
        AuthorizationGuideKind.PROTECTED_CREDENTIAL_PATH -> R.string.auth_guide_protected_path_title
        else -> R.string.auth_guide_permission_denied_title
    }
    val body = when (guide.kind) {
        AuthorizationGuideKind.PROTECTED_CREDENTIAL_PATH -> R.string.auth_guide_body_credential
        AuthorizationGuideKind.MACOS_FULL_DISK_ACCESS -> R.string.auth_guide_body_macos
        AuthorizationGuideKind.LINUX_TERMINAL -> R.string.auth_guide_body_linux
        AuthorizationGuideKind.WINDOWS_UAC -> R.string.auth_guide_body_windows
        AuthorizationGuideKind.GENERIC_PERMISSION -> R.string.auth_guide_body_generic
        AuthorizationGuideKind.ANDROID_DOWNLOAD_SAF -> R.string.auth_guide_body_android_saf
    }
    val tokens = MaterialTheme.berryTokens
    Column(
        modifier = modifier
            .fillMaxWidth()
            .testTag("authorization-guide-${guide.kind.name.lowercase()}"),
    ) {
        Text(
            text = stringResource(title),
            style = MaterialTheme.typography.bodyMedium,
            color = tokens.fg,
        )
        Text(
            text = stringResource(body),
            style = MaterialTheme.typography.bodySmall,
            color = tokens.hint,
            modifier = Modifier.padding(top = 2.dp),
        )
        guide.path?.takeIf { it.isNotBlank() }?.let { path ->
            Text(
                text = path,
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                color = tokens.fg,
                modifier = Modifier.padding(top = 4.dp).testTag("authorization-guide-path"),
            )
        }
        guide.osCode?.takeIf { it.isNotBlank() }?.let { osCode ->
            Text(
                text = stringResource(R.string.auth_guide_os_code, osCode),
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                color = tokens.hint,
                modifier = Modifier.padding(top = 2.dp).testTag("authorization-guide-os-code"),
            )
        }
        if (guide.requiresElevation && guide.kind == AuthorizationGuideKind.WINDOWS_UAC) {
            Text(
                text = stringResource(R.string.auth_guide_elevation_hint),
                style = MaterialTheme.typography.bodySmall,
                color = tokens.hint,
                modifier = Modifier.padding(top = 2.dp).testTag("authorization-guide-elevation"),
            )
        }
        guide.manualCommand?.takeIf { it.isNotBlank() }?.let { command ->
            Text(
                text = stringResource(R.string.auth_guide_command_label),
                style = MaterialTheme.typography.bodySmall,
                color = tokens.hint,
                modifier = Modifier.padding(top = 6.dp),
            )
            Text(
                text = command,
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                color = tokens.fg,
                modifier = Modifier.padding(top = 2.dp).testTag("authorization-guide-command"),
            )
        }
    }
}

/** Opens this app's system settings page (stored under Settings → Storage). */
internal fun openAppDetailsSettings(context: Context) {
    runCatching {
        val intent = Intent(
            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.fromParts("package", context.packageName, null),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
    }
}

/**
 * Android-side storage authorization guidance shown on the Storage settings
 * page: downloads/exports use SAF (`CreateDocument`), so no broad storage
 * permission exists to grant — the actionable paths are the system file
 * picker and the app's own storage settings.
 */
@Composable
fun AndroidStorageAccessSection(modifier: Modifier = Modifier) {
    val context = LocalContext.current
    SettingsSection(
        title = stringResource(R.string.auth_guide_android_storage_title),
        modifier = modifier.testTag("android-storage-access"),
    ) {
        SettingsRow(
            label = stringResource(R.string.auth_guide_android_storage_body),
            onClick = { openAppDetailsSettings(context) },
        )
        Row(modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
            SettingsSmallButton(
                label = stringResource(R.string.auth_guide_android_open_settings),
                onClick = { openAppDetailsSettings(context) },
            )
        }
    }
}
