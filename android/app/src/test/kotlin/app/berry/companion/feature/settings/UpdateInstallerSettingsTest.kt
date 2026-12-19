package app.berry.companion.feature.settings

import android.provider.Settings
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * 「点一下跳到允许安装未知应用的那一页」在 ColorOS 上曾经是死路：只有
 * `ACTION_MANAGE_UNKNOWN_APP_SOURCES` 一个候选，OEM 没有那个 Activity 时直接返回 false，
 * 更新面板的提示点了没反应。这里钉住候选的顺序与内容。
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class UpdateInstallerSettingsTest {

    @Test
    fun `offers the app's own switch first, then the app list, then the app info page`() {
        val intents = unknownSourcesIntents("com.berry.bot")
        assertEquals(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, intents[0].action)
        assertEquals("package:com.berry.bot", intents[0].dataString)
        // flattenToShortString drops a class name that equals the package: compare the two halves instead.
        assertEquals("com.android.settings", intents[1].component?.packageName)
        assertEquals("com.android.settings.Settings\$AppInstallSettingsActivity", intents[1].component?.className)
        assertEquals(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, intents[2].action)
        assertEquals(null, intents[2].data)
        assertEquals(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, intents[3].action)
        assertEquals("package:com.berry.bot", intents[3].dataString)
        assertEquals(Settings.ACTION_MANAGE_APPLICATIONS_SETTINGS, intents.last().action)
        assertTrue(intents.all { it.flags and android.content.Intent.FLAG_ACTIVITY_NEW_TASK != 0 })
    }
}
