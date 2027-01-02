package app.berry.companion.di

import android.app.Application
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import app.berry.data.auth.AuthEvents
import app.berry.data.auth.HubCredentials
import app.berry.data.auth.InMemoryCredentialStore
import app.berry.data.core.CoreBackedChatSessionApi
import app.berry.data.core.CoreHubStream
import app.berry.data.core.CoreMessagesApi
import app.berry.data.core.CoreSessionStore
import app.berry.data.core.CoreTimelineSession
import java.io.File
import kotlin.test.Test
import kotlin.test.assertIs
import kotlin.test.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Berry 2.2 (`2.2-W3-03`): a paired `HubGraph` must assemble the Rust core
 * components (core WebSocket stream, core session store, core message plane,
 * core-backed chat api, presenter timeline feed) and turn on the compat bridge
 * that reads the core's live `SessionView`. Runs only when the host native
 * library is built (`-PberryUniffiHostLibDir=...`).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
class HubGraphCoreWiringTest {
    private val context get() = ApplicationProvider.getApplicationContext<Context>()

    @Test
    fun pairedHubGraphUsesCoreFfiComponents() {
        val libDir = System.getProperty("jna.library.path").orEmpty()
        assumeTrue(
            "host libberry_client_uniffi is not built",
            File(libDir, System.mapLibraryName("berry_client_uniffi")).exists(),
        )
        val hubUrl = "https://127.0.0.1:1"
        val credentials = InMemoryCredentialStore().apply {
            set(HubCredentials(hubUrl = hubUrl, accessToken = "test-opaque-token"))
        }
        HubGraph(
            hubUrl = hubUrl,
            credentialStore = credentials,
            authEvents = AuthEvents { _, _ -> },
            context = context,
            nowMs = { 0L },
        ).use { graph ->
            assertIs<CoreHubStream>(graph.sseEngine)
            assertIs<CoreSessionStore>(graph.sessionStore)
            assertIs<CoreMessagesApi>(graph.messagesApi)
            assertIs<CoreBackedChatSessionApi>(graph.chatApi)
            assertTrue(graph.session.api.legacyCompatEnabled)
            assertIs<CoreTimelineSession>(graph.openCoreTimeline("s1", graph.scope))
            assertTrue(graph.presenters.contractVersion() >= 1u)
        }
    }
}
