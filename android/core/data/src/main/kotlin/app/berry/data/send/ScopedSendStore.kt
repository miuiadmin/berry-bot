package app.berry.data.send

import java.io.File
import java.security.MessageDigest

/** One directory per logical Hub. Do not use the rotating JWT or transport URL as owner.
 * Preserve entries of other accounts across a sign-out/re-pair. Legacy entries have no
 * owner tag: they remain in the legacy file, never assigned to a different current user.
 */
fun scopedSendStore(legacy: File, uid: Long?, namespace: String?): SendOutboxStore {
    if (uid == null || namespace.isNullOrBlank()) return object : SendOutboxStore {
        override suspend fun load() = emptyList<OutboxedSend>()
        override fun save(entries: List<OutboxedSend>) = error("Unverified outbox identity")
    }
    val digest = MessageDigest.getInstance("SHA-256").digest("$uid:$namespace".toByteArray())
    val owner = digest.joinToString("") { "%02x".format(it) }
    val disk = SendOutboxStore.OnDisk(File(legacy.parentFile, "${legacy.nameWithoutExtension}-$owner.json"))
    return object : SendOutboxStore {
        override suspend fun load() = disk.load().also { rows -> check(rows.all { it.owner == owner }) }
        override fun save(entries: List<OutboxedSend>) = disk.save(entries.map { it.copy(owner = owner) })
    }
}
