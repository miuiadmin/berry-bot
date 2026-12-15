package app.berry.companion

import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The agent-OTA upgrade notes (the live `machine.runnerState.upgrade` record
 * in words, web `settings.machines.ota.*`) in the app's four languages: a
 * key missing from one language, a blank translation, or a translation that
 * dropped the running version's format argument is red here.
 */
class AgentUpgradeStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    private val sentences = mapOf(
        "agent_upgrade_note_sending" to emptyList<String>(),
        "agent_upgrade_note_checking" to emptyList(),
        "agent_upgrade_note_installing" to emptyList(),
        "agent_upgrade_note_waiting_idle" to emptyList(),
        "agent_upgrade_note_switching" to emptyList(),
        "agent_upgrade_note_manual" to emptyList(),
        "agent_upgrade_note_unknown" to emptyList(),
        "agent_upgrade_note_pending" to emptyList(),
        "agent_upgrade_note_checked" to emptyList(),
        "agent_upgrade_note_available" to emptyList(),
        "agent_upgrade_note_running" to listOf("%1\$s"),
        "agent_upgrade_fail_certificate" to emptyList(),
        "agent_upgrade_fail_offline" to emptyList(),
        "agent_upgrade_fail_integrity" to emptyList(),
        "agent_upgrade_recheck" to emptyList(),
        "agent_upgrade_dismiss" to emptyList(),
    )

    private val resDir: File by lazy {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            if (File(dir, "src/main/res/values/strings.xml").isFile) return@lazy File(dir, "src/main/res")
            dir = dir.parentFile ?: return@repeat
        }
        error("src/main/res not found from ${System.getProperty("user.dir")}")
    }

    private fun strings(localeDir: String): Map<String, String> {
        val text = File(resDir, "$localeDir/strings.xml").readText()
        return Regex("""<string name="([^"]+)">(.*?)</string>""", setOf(RegexOption.DOT_MATCHES_ALL))
            .findAll(text)
            .associate { it.groupValues[1] to it.groupValues[2] }
    }

    private fun arguments(sentence: String): List<String> =
        Regex("""%[1-9]\d*\${'$'}[sd]""").findAll(sentence).map { it.value }.sorted().toList()

    @Test
    fun `every upgrade note is in all four languages`() {
        for ((dir, _) in locales) {
            val table = strings(dir)
            for ((key, args) in sentences) {
                val value = table[key]
                assertTrue(!value.isNullOrBlank(), "$key is missing or blank in res/$dir")
                assertEquals(args, arguments(value), "$key format arguments in res/$dir")
            }
        }
    }

    @Test
    fun `no language repeats the English`() {
        val english = strings("values")
        for ((dir, _) in locales.drop(1)) {
            val table = strings(dir)
            for (key in sentences.keys) {
                assertTrue(table[key] != english[key], "$key repeats the English in res/$dir")
            }
        }
    }

    @Test
    fun `the failure fallback the notes classify into still exists`() {
        for ((dir, _) in locales) {
            val value = strings(dir)["machines_upgrade_runner_failed"]
            assertTrue(!value.isNullOrBlank(), "machines_upgrade_runner_failed is missing or blank in res/$dir")
        }
    }
}
