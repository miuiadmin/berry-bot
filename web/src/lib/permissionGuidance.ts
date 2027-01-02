/**
 * Structured `permission_denied` guidance (`2.2-W2-06` / W0-11): the runner
 * reports `{path, osCode, guidance, requiresElevation}` so the web page can
 * explain the OS boundary (macOS TCC, Linux terminal diagnostic, Windows
 * UAC/ACL) instead of showing a bare "HTTP 403" string.
 */

export type PermissionGuidanceKind =
    | 'protected_credential_path'
    | 'macos_full_disk_access'
    | 'linux_terminal'
    | 'windows_uac'
    | 'generic_permission'

export type PermissionDeniedInfo = {
    code: 'permission_denied'
    message?: string
    path?: string
    osCode?: string
    guidance?: PermissionGuidanceKind
    requiresElevation?: boolean
}

export type PermissionGuidanceCopy = {
    kind: PermissionGuidanceKind
    title: string
    body: string
    path: string | null
    osCode: string | null
    command: string | null
    requiresElevation: boolean
}

type Translate = (key: string, params?: Record<string, string | number>) => string

const KNOWN_GUIDANCE = new Set<PermissionGuidanceKind>([
    'protected_credential_path',
    'macos_full_disk_access',
    'linux_terminal',
    'windows_uac',
    'generic_permission',
])

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function trimmed(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function pathFromMessage(message: string | undefined): string | undefined {
    if (!message) return undefined
    const markers = [' cannot be ', ' is in a protected']
        .map((marker) => ({ marker, index: message.indexOf(marker) }))
        .filter((entry) => entry.index > 0)
        .sort((left, right) => left.index - right.index)
    if (markers.length === 0) return undefined
    const path = message.slice(0, markers[0].index).trim().replace(/^"+|"+$/g, '')
    return path.length > 0 ? path : undefined
}

/**
 * Parse a hub error body (`{code,error,message,path,osCode,guidance,
 * requiresElevation}` legacy or `{error:{code,message,...}}` v1). Returns null
 * unless the body names `permission_denied`.
 */
export function parsePermissionDeniedBody(body: string | null | undefined): PermissionDeniedInfo | null {
    if (!body) return null
    let parsed: unknown
    try {
        parsed = JSON.parse(body)
    } catch {
        return null
    }
    if (!isRecord(parsed)) return null
    const nested = isRecord(parsed.error) ? parsed.error : undefined
    const inner = nested ?? parsed
    const code = trimmed(inner.code) ?? trimmed(nested?.code) ?? trimmed(parsed.code)
    if (code !== 'permission_denied') return null
    const message = trimmed(inner.message)
        ?? trimmed(nested?.message)
        ?? trimmed(parsed.message)
        ?? trimmed(typeof parsed.error === 'string' ? parsed.error : undefined)
    const path = trimmed(inner.path) ?? trimmed(parsed.path) ?? pathFromMessage(message)
    const osCode = trimmed(inner.osCode) ?? trimmed(inner.os_code) ?? trimmed(parsed.osCode)
    const rawGuidance = trimmed(inner.guidance) ?? trimmed(parsed.guidance)
    const guidance = rawGuidance && KNOWN_GUIDANCE.has(rawGuidance as PermissionGuidanceKind)
        ? rawGuidance as PermissionGuidanceKind
        : undefined
    const requiresElevation = inner.requiresElevation === true
        || inner.requires_elevation === true
        || parsed.requiresElevation === true
    return {
        code: 'permission_denied',
        ...(message ? { message } : {}),
        ...(path ? { path } : {}),
        ...(osCode ? { osCode } : {}),
        ...(guidance ? { guidance } : {}),
        ...(requiresElevation ? { requiresElevation: true } : {}),
    }
}

/** Classify the guide kind, using the runner's `guidance` when present. */
export function permissionGuidanceKind(
    info: PermissionDeniedInfo,
    platform?: string | null
): PermissionGuidanceKind {
    if (info.guidance) return info.guidance
    if (info.message?.toLowerCase().includes('protected credential/sensitive location')) {
        return 'protected_credential_path'
    }
    const key = platform?.trim().toLowerCase() ?? ''
    if (key.startsWith('win')) return 'windows_uac'
    if (key.startsWith('darwin') || key.startsWith('mac') || key.startsWith('osx')) {
        return 'macos_full_disk_access'
    }
    if (key.startsWith('linux')) return 'linux_terminal'
    return 'generic_permission'
}

/** Same read-only diagnostic as the Android guide; never includes sudo. */
export function linuxDiagnosticCommand(path: string | null | undefined): string {
    if (!path) return 'ls -ld <path>'
    return `ls -ld '${path.replace(/'/g, "'\\''")}'`
}

export function describePermissionDenied(
    info: PermissionDeniedInfo,
    platform: string | null | undefined,
    t: Translate
): PermissionGuidanceCopy {
    const kind = permissionGuidanceKind(info, platform)
    const path = info.path ?? null
    const title = kind === 'protected_credential_path'
        ? t('permission.title.credential')
        : t('permission.title.default')
    const body = kind === 'protected_credential_path'
        ? t('permission.body.credential')
        : kind === 'windows_uac'
            ? t('permission.body.windowsUac')
            : kind === 'macos_full_disk_access'
                ? t('permission.body.macos')
                : kind === 'linux_terminal'
                    ? t('permission.body.linux')
                    : t('permission.body.generic')
    return {
        kind,
        title,
        body,
        path,
        osCode: info.osCode ?? null,
        command: kind === 'linux_terminal' ? linuxDiagnosticCommand(path) : null,
        requiresElevation: Boolean(info.requiresElevation || kind === 'windows_uac'),
    }
}
