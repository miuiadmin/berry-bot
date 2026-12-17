package app.berry.data.update

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull
import okhttp3.OkHttpClient
import okhttp3.Request

/**
 * "Is there a newer build than the one running?" against the fork's public
 * release feed (distribution repository `miuiadmin/berry-bot`).
 *
 * The answer is decided by the *asset name*, not by the tag: an APK is
 * `…-<versionCode>.apk`, so the trailing integer compared against this build's
 * `BuildConfig.VERSION_CODE` is exactly the comparison Android's installer
 * makes — a tag string is only what the page prints. Nothing is trusted from
 * the feed beyond that: drafts and prereleases are not offered, a release with
 * no installable asset is [UpdateFailure.NoApkAsset], and a body that is not a
 * release object is [UpdateFailure.MalformedRelease].
 *
 * No token is sent: the repository is public, and a token shipped inside an APK
 * is a token given away (its unauthenticated quota is `UpdateFailure.RateLimited`).
 */
class UpdateChecker(
    private val client: OkHttpClient,
    private val currentVersionCode: Int,
    private val userAgent: String,
    private val releaseUrl: String = RELEASE_LATEST_URL,
    /**
     * Where the Core is, read at check time rather than when the graph was built.
     *
     * The paired hub is loaded from disk asynchronously, so a string captured in a constructor is null on a cold start —
     * and the check then quietly asks GitHub, which is the one thing a blocked network cannot answer (2026-12-17: the
     * "could not read the published version" panel outlived the fix that added the Core route).
     */
    private val coreOrigin: () -> String? = { null },
    private val coreClient: OkHttpClient? = client,
) {

    /** Reads the feed and compares it with the running build. */
    suspend fun check(): UpdateCheckResult {
        val release = fetchLatestReleaseWithFallback()
        val (apk, versionCode) = release.installableApk()
            ?: throw UpdateFailureException(UpdateFailure.NoApkAsset)
        val update = AvailableUpdate(
            tagName = release.tagName,
            versionName = releaseVersionName(release.tagName),
            versionCode = versionCode,
            notes = release.notes,
            apk = apk,
            checksums = release.checksumsAsset(),
        )
        return if (isNewerVersion(versionCode, currentVersionCode)) {
            UpdateCheckResult.Available(update)
        } else {
            UpdateCheckResult.UpToDate(remoteVersionCode = versionCode, tagName = release.tagName)
        }
    }

    /**
     * The Core's answer when it has one, GitHub's when it does not: a Core build older than the proxy simply 404s, and
     * that must read as "ask GitHub", not as "no release exists".
     */
    private suspend fun fetchLatestReleaseWithFallback(): LatestRelease {
        val origin = coreOrigin()?.trim()?.trimEnd('/')?.takeIf { it.isNotEmpty() }
        if (origin != null) {
            try {
                val release = parseLatestRelease((coreClient ?: client).fetchText(coreReleaseRequest(coreReleaseUrl(origin))))
                // The APK itself is a GitHub asset. A phone that could not read the feed cannot download from
                // `github.com` either, so every URL is pointed back through the Core that just answered
                // (`/gh/<owner>/<repo>/releases/download/...`), which streams the same bytes live.
                return release.throughCoreProxy(origin)
            } catch (_: UpdateFailureException) {
                // Fall through: an older Core, or a network that answers neither.
            }
        }
        return fetchLatestRelease()
    }

    private fun coreReleaseRequest(url: String): Request = Request.Builder()
        .url(url)
        .header("Accept", GITHUB_ACCEPT)
        .header("User-Agent", userAgent)
        .build()

    /** Every asset URL rewritten to the Core's release proxy, so an install does not need GitHub either. */
    private fun LatestRelease.throughCoreProxy(origin: String): LatestRelease = copy(
        assets = assets.map { asset ->
            val path = asset.url.substringAfter("https://github.com/", "").takeIf { it.isNotEmpty() }
            if (path == null) asset else asset.copy(url = "$origin/gh/$path")
        }
    )

    /** The feed's newest published release, unparsed into a comparison. */
    suspend fun fetchLatestRelease(): LatestRelease {
        val request = Request.Builder()
            .url(releaseUrl)
            // Headers the REST API asks for; no Authorization — see the class note.
            .header("Accept", GITHUB_ACCEPT)
            .header("X-GitHub-Api-Version", GITHUB_API_VERSION)
            .header("User-Agent", userAgent)
            .build()
        return parseLatestRelease(client.fetchText(request))
    }

    companion object {
        /** `GET /repos/{owner}/{repo}/releases/latest` of the distribution repository. */
        const val RELEASE_LATEST_URL: String =
            "https://api.github.com/repos/miuiadmin/berry-bot/releases/latest"

        /**
         * The same question asked of the Core the phone is already paired with (`GET /gh/api/repos/...`), because a
         * network that cannot reach `api.github.com` cannot answer it at all — the check only ever said "could not read
         * the published version" (2026-12-17). The Core returns GitHub's own shape, so nothing else changes.
         */
        fun coreReleaseUrl(coreBaseUrl: String): String =
            "${coreBaseUrl.trim().trimEnd('/')}/gh/api/repos/miuiadmin/berry-bot/releases/latest"
    }
}

/**
 * Parses a release object. Drafts and prereleases are refused as
 * [UpdateFailure.NoRelease] rather than offered: `/releases/latest` already
 * excludes them, and a feed that hands one over anyway must not become an
 * install prompt.
 */
internal fun parseLatestRelease(body: String): LatestRelease {
    val root = try {
        Json.parseToJsonElement(body)
    } catch (_: IllegalArgumentException) {
        throw UpdateFailureException(UpdateFailure.MalformedRelease)
    } as? JsonObject ?: throw UpdateFailureException(UpdateFailure.MalformedRelease)

    val draft = (root["draft"] as? JsonPrimitive)?.booleanOrNull ?: false
    val prerelease = (root["prerelease"] as? JsonPrimitive)?.booleanOrNull ?: false
    if (draft || prerelease) throw UpdateFailureException(UpdateFailure.NoRelease)

    val tagName = (root["tag_name"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
    if (tagName.isEmpty()) throw UpdateFailureException(UpdateFailure.MalformedRelease)
    val notes = (root["body"] as? JsonPrimitive)?.contentOrNull.orEmpty()
    val assets = root["assets"] as? JsonArray
        ?: throw UpdateFailureException(UpdateFailure.MalformedRelease)
    return LatestRelease(
        tagName = tagName,
        notes = notes,
        // An asset without a name or a download URL cannot be installed, so it is
        // dropped rather than carried around as a broken option.
        assets = assets.mapNotNull { it.toReleaseAsset() },
    )
}

private fun JsonElement.toReleaseAsset(): ReleaseAsset? {
    val obj = this as? JsonObject ?: return null
    val name = (obj["name"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
    val url = (obj["browser_download_url"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
    if (name.isEmpty() || url.isEmpty()) return null
    return ReleaseAsset(
        name = name,
        url = url,
        sizeBytes = (obj["size"] as? JsonPrimitive)?.longOrNull ?: 0L,
    )
}
