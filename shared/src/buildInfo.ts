export const APP_VERSION = '0.2.78'

/**
 * Which commit this executable was built from, and who built it (0.2.78).
 *
 * `cli/scripts/build-executable.ts` writes these three into the file as it compiles (`--define`): CI builds a pushed
 * commit and knows its hash; a build on a workstation knows none. Run from source, or by an older executable, they
 * are undefined, and `BUILD` says `source: 'unknown'`.
 *
 * `/health.version` is a label the installer chose (`BERRY_BUILD_TAG`). This is in the file: the answer to "is the
 * production hub the release, or something somebody compiled" without comparing hashes by hand (2026-12-25: a hub
 * ran a workstation build for a day, and `/health` called it by the release's tag).
 */
declare const __BERRY_BUILD_COMMIT__: string | undefined
declare const __BERRY_BUILD_SOURCE__: string | undefined
declare const __BERRY_BUILD_TIME__: string | undefined

export type BuildSource = 'ci' | 'local' | 'unknown'

export type BuildInfo = {
    /** The commit's full hash, or null when the build did not know it. */
    commit: string | null
    source: BuildSource
    /** When the executable was built (ISO 8601), or null when the build did not say. */
    builtAt: string | null
}

// Each is read behind a `typeof`: run from source none of them exists, and a bare read would throw there.
const commit = typeof __BERRY_BUILD_COMMIT__ === 'string' ? __BERRY_BUILD_COMMIT__ : ''
const source = typeof __BERRY_BUILD_SOURCE__ === 'string' ? __BERRY_BUILD_SOURCE__ : ''
const builtAt = typeof __BERRY_BUILD_TIME__ === 'string' ? __BERRY_BUILD_TIME__ : ''

export const BUILD: BuildInfo = {
    commit: commit || null,
    source: source === 'ci' || source === 'local' ? source : 'unknown',
    builtAt: builtAt || null
}
