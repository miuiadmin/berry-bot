/** Semver ordering for the parts a release tag carries; anything unparsable is older. */
function parseVersion(version: string | undefined): number[] | null {
    if (typeof version !== 'string') return null
    const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
    return match ? match.slice(1, 4).map(Number) : null
}

/** True when `candidate` is a strictly newer release than `current` — the only case this loop acts on. */
export function isNewerVersion(candidate: string | undefined, current: string | undefined): boolean {
    const a = parseVersion(candidate)
    const b = parseVersion(current)
    if (!a || !b) return false
    for (let i = 0; i < 3; i += 1) {
        if (a[i]! !== b[i]!) return a[i]! > b[i]!
    }
    return false
}
