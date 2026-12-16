package app.berry.companion.feature.chat

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * `inactiveSessionBanner` is the Android twin of web `inactiveSessionBannerKey`. A resume the hub is running is now on
 * the row (`metadata.resumingSince`), so a phone that reconnected mid-resume says "restoring" rather than "stopped" —
 * the same copy the web shows, in the same order: a live session says nothing, a re-check outranks everything, then the
 * resume marker, then archived/disconnected.
 */
class InactiveSessionBannerResumingTest {
    @Test
    fun `a live session says nothing, and a re-check outranks the resume marker`() {
        assertNull(inactiveSessionBanner(active = true, archived = false, canResume = true, resuming = true))
        assertEquals(
            InactiveSessionBanner.CHECKING,
            inactiveSessionBanner(active = false, archived = false, canResume = true, checking = true, resuming = true),
        )
    }

    @Test
    fun `a resume under way is named as one, whatever the archived copy would have said`() {
        assertEquals(
            InactiveSessionBanner.RESUMING,
            inactiveSessionBanner(active = false, archived = false, canResume = true, resuming = true),
        )
        // Archived rows keep their own copy once the resume is over; while it runs, the row is being opened, not archived.
        assertEquals(
            InactiveSessionBanner.RESUMING,
            inactiveSessionBanner(active = false, archived = true, canResume = true, resuming = true),
        )
    }

    @Test
    fun `without a marker the old verdicts are unchanged`() {
        assertEquals(
            InactiveSessionBanner.DISCONNECTED_RESUME,
            inactiveSessionBanner(active = false, archived = false, canResume = true),
        )
        assertEquals(
            InactiveSessionBanner.CANNOT_RESUME,
            inactiveSessionBanner(active = false, archived = true, canResume = false),
        )
    }
}
