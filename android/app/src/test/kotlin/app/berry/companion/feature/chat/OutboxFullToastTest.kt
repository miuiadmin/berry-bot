package app.berry.companion.feature.chat

import android.content.Context
import android.content.res.Configuration
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.test.core.app.ApplicationProvider
import app.berry.companion.ui.components.BerryToastHost
import app.berry.companion.ui.components.BerryToastHostState
import app.berry.companion.ui.components.BerryToastTimer
import app.berry.companion.ui.theme.BerryTheme
import java.util.Locale
import kotlin.test.assertNotNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class OutboxFullToastTest {
    @get:Rule val compose = createComposeRule()

    @Test fun `the full outbox toast uses the exact Web copy for both send paths in every language`() {
        val toasts = BerryToastHostState(BerryToastTimer { _, _ -> {} })
        compose.setContent {
            BerryTheme(dynamicColor = false) {
                Surface(Modifier.fillMaxSize()) { BerryToastHost(toasts) }
            }
        }
        val app = ApplicationProvider.getApplicationContext<Context>()
        for ((locale, title, notSent, kept) in webCopy) {
            val context = app.createConfigurationContext(Configuration(app.resources.configuration).apply {
                setLocale(Locale.forLanguageTag(locale))
            })
            for ((keptInComposer, body) in listOf(false to notSent, true to kept)) {
                compose.runOnIdle {
                    toasts.dismissAll()
                    toasts.show(assertNotNull(chatNoticeToast(context, ChatNotice.SendOutboxFull(kept = keptInComposer))))
                }
                compose.onNodeWithTag("toast-title", useUnmergedTree = true).assertIsDisplayed().assertTextEquals(title)
                compose.onNodeWithTag("toast-body", useUnmergedTree = true).assertIsDisplayed().assertTextEquals(body)
                compose.onNodeWithTag("toast-action", useUnmergedTree = true).assertDoesNotExist()
            }
        }
    }

    private data class Copy(val locale: String, val title: String, val notSent: String, val kept: String)

    // send.blocked.{title,outboxFull,outboxFullKept} from the four Web catalogs.
    private val webCopy = listOf(
        Copy(
            "en", "Cannot send message",
            "Too many messages of this tab are still unsent. Retry or remove some of them first; this one was not sent.",
            "Too many messages of this tab are still unsent. Retry or remove some of them first; this one is still in the composer.",
        ),
        Copy(
            "zh-CN", "无法发送消息",
            "这个标签页里没发出去的消息太多了，先重试或删掉几条再发；这一条没有发。",
            "这个标签页里没发出去的消息太多了，先重试或删掉几条再发；这一条还留在输入框里。",
        ),
        Copy(
            "ja", "メッセージを送信できません",
            "このタブには未送信のメッセージが多すぎます。先にいくつか再送か削除してください。このメッセージは送信されていません。",
            "このタブには未送信のメッセージが多すぎます。先にいくつか再送か削除してください。このメッセージは入力欄に残っています。",
        ),
        Copy(
            "ru", "Не удаётся отправить сообщение",
            "В этой вкладке слишком много неотправленных сообщений. Сначала повторите или удалите часть из них; это сообщение не отправлено.",
            "В этой вкладке слишком много неотправленных сообщений. Сначала повторите или удалите часть из них; это сообщение осталось в поле ввода.",
        ),
    )
}
