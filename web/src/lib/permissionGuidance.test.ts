import { describe, expect, it } from 'vitest'
import {
    describePermissionDenied,
    linuxDiagnosticCommand,
    parsePermissionDeniedBody,
    permissionGuidanceKind,
} from './permissionGuidance'

const translations: Record<string, string> = {
    'permission.title.default': 'Storage access needed',
    'permission.title.credential': 'Protected credential path',
    'permission.body.windowsUac': 'Windows UAC guidance',
    'permission.body.macos': 'macOS TCC guidance',
    'permission.body.linux': 'Linux terminal guidance',
    'permission.body.credential': 'Credential guidance',
    'permission.body.generic': 'Generic guidance',
    'permission.command.label': 'Run on that machine:',
}

function t(key: string): string {
    return translations[key] ?? key
}

describe('permission_denied guidance', () => {
    it('parses legacy and nested v1 bodies including UAC fields', () => {
        const legacy = parsePermissionDeniedBody(JSON.stringify({
            code: 'permission_denied',
            error: 'C:\\Secret cannot be listed: Access is denied.',
            message: 'C:\\Secret cannot be listed: Access is denied.',
            path: 'C:\\Secret',
            osCode: 'ERROR_ACCESS_DENIED',
            guidance: 'windows_uac',
            requiresElevation: true,
        }))
        expect(legacy).toMatchObject({
            code: 'permission_denied',
            path: 'C:\\Secret',
            osCode: 'ERROR_ACCESS_DENIED',
            guidance: 'windows_uac',
            requiresElevation: true,
        })
        const nested = parsePermissionDeniedBody(JSON.stringify({
            error: {
                code: 'permission_denied',
                message: '/srv/a cannot be listed: Permission denied',
                path: '/srv/a',
                osCode: 'EACCES',
                guidance: 'linux_terminal',
                requiresElevation: false,
            },
        }))
        expect(nested).toMatchObject({ path: '/srv/a', osCode: 'EACCES', guidance: 'linux_terminal' })
        expect(nested?.requiresElevation).toBeUndefined()
    })

    it('derives the path from the message and rejects other codes', () => {
        const derived = parsePermissionDeniedBody(JSON.stringify({
            code: 'permission_denied',
            message: '/opt/private cannot be read: Permission denied',
        }))
        expect(derived?.path).toBe('/opt/private')
        expect(parsePermissionDeniedBody('{"code":"local_not_found","message":"gone"}')).toBeNull()
        expect(parsePermissionDeniedBody('not json')).toBeNull()
    })

    it('classifies by server guidance or platform fallback', () => {
        const base = { code: 'permission_denied' as const }
        expect(permissionGuidanceKind({ ...base, guidance: 'windows_uac' }, null)).toBe('windows_uac')
        expect(permissionGuidanceKind(base, 'darwin-arm64')).toBe('macos_full_disk_access')
        expect(permissionGuidanceKind(base, 'linux-x64')).toBe('linux_terminal')
        expect(permissionGuidanceKind({ ...base, message: '/home/me/.ssh is in a protected credential/sensitive location' }, 'linux-x64'))
            .toBe('protected_credential_path')
    })

    it('describes Windows UAC, Linux terminal diagnostic and credential guidance', () => {
        const win = describePermissionDenied(
            { code: 'permission_denied', path: 'C:\\Secret', osCode: 'ERROR_ACCESS_DENIED', guidance: 'windows_uac', requiresElevation: true },
            null,
            t,
        )
        expect(win.kind).toBe('windows_uac')
        expect(win.body).toBe('Windows UAC guidance')
        expect(win.requiresElevation).toBe(true)
        expect(win.command).toBeNull()

        const linux = describePermissionDenied(
            { code: 'permission_denied', path: "/tmp/a'b", osCode: 'EACCES', guidance: 'linux_terminal' },
            null,
            t,
        )
        expect(linux.kind).toBe('linux_terminal')
        expect(linux.command).toBe("ls -ld '/tmp/a'\\''b'")
        expect(linux.command?.includes('sudo')).toBe(false)
        expect(linuxDiagnosticCommand(null)).toBe('ls -ld <path>')

        const credential = describePermissionDenied(
            { code: 'permission_denied', guidance: 'protected_credential_path', path: '/home/me/.ssh' },
            null,
            t,
        )
        expect(credential.kind).toBe('protected_credential_path')
        expect(credential.title).toBe('Protected credential path')
        expect(credential.requiresElevation).toBe(false)
    })
})
