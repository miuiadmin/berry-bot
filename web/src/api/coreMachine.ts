/**
 * Native `/api/v1` adapters for what a session's machine does for the page
 * (W2-03/W3-02): skills, slash commands, directories, files, Git and machine
 * directory probes. Ported from `core-bridge/routes-machine.ts`; the shapes
 * stay the page's legacy envelopes (`{success:false,error}` at HTTP 200 for
 * machine refusals, a lost login still thrown).
 */

import type {
    FileReadResponse,
    GitCommandResponse,
    ListDirectoryResponse,
    MachineListDirectoryResponse,
    MachinePathsExistsResponse,
    SkillsResponse,
    SlashCommandsResponse
} from '@/types/api'
import type { FileSearchResponse, FileSearchItem } from '@/types/api'
import {
    coreNativeErrorMessage,
    coreNativeErrorStatus,
    isRecord,
    type CoreNativeTransport
} from './coreNative'
import { parsePermissionDeniedBody } from '@/lib/permissionGuidance'

const enc = encodeURIComponent

function text(value: unknown): string {
    return typeof value === 'string' ? value : ''
}

function optionalText(value: unknown): { description?: string } {
    return typeof value === 'string' && value.length > 0 ? { description: value } : {}
}

function errorCode(error: unknown): string {
    const code = (error as { code?: unknown } | null)?.code
    return typeof code === 'string' ? code : 'machine_unavailable'
}

function permissionOf(error: unknown): Record<string, unknown> {
    const body = (error as { body?: unknown } | null)?.body
    if (typeof body !== 'string') return {}
    const permission = parsePermissionDeniedBody(body)
    return permission ? { permission } : {}
}

function refused(error: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { success: false, error: coreNativeErrorMessage(error), code: errorCode(error), ...permissionOf(error), ...extra }
}

function cannotAsk(error: unknown): boolean {
    const why = errorCode(error)
    return why === 'method_not_found' || why === 'runner_unavailable' || why === 'timeout'
}

function nothingFound(error: unknown, empty: Record<string, unknown>): Record<string, unknown> {
    return cannotAsk(error) ? { success: true, ...empty } : refused(error)
}

function rethrowLogin(error: unknown): void {
    if (coreNativeErrorStatus(error) === 401) throw error
}

interface RawDirectoryEntry {
    name?: unknown
    isDir?: unknown
    size?: unknown
    modifiedAt?: unknown
    isGitRepo?: unknown
}

function directoryEntries(raw: unknown, includeHidden: boolean): Array<Record<string, unknown>> {
    if (!Array.isArray(raw)) return []
    const out: Array<Record<string, unknown>> = []
    for (const entry of raw) {
        if (!isRecord(entry) || typeof entry.name !== 'string') continue
        if (!includeHidden && entry.name.startsWith('.')) continue
        out.push({
            name: entry.name,
            type: entry.isDir === true ? 'directory' : 'file',
            ...(typeof entry.size === 'number' && Number.isFinite(entry.size) ? { size: entry.size } : {}),
            ...(typeof entry.modifiedAt === 'number' && Number.isFinite(entry.modifiedAt) ? { modified: entry.modifiedAt } : {}),
            ...(entry.isGitRepo === true ? { isGitRepo: true } : {})
        })
    }
    return out
}

function fileItems(paths: unknown, cwd: string | null): FileSearchItem[] {
    if (!Array.isArray(paths)) return []
    const root = cwd ? (cwd.endsWith('/') ? cwd : `${cwd}/`) : null
    return paths.filter((path): path is string => typeof path === 'string').map((fullPath) => {
        const filePath = root && fullPath.startsWith(root) ? fullPath.slice(root.length) : fullPath
        return {
            fileName: fullPath.slice(fullPath.lastIndexOf('/') + 1),
            filePath,
            fullPath,
            fileType: 'file'
        }
    })
}

const sessionPath = (sessionId: string, tail: string): string =>
    `/api/v1/sessions/${enc(sessionId)}/${tail}`

export async function nativeGetSkills(
    t: CoreNativeTransport,
    sessionId: string,
    options?: { signal?: AbortSignal }
): Promise<SkillsResponse> {
    try {
        const raw = await t.request('GET', sessionPath(sessionId, 'skills'), { signal: options?.signal })
        const skills = isRecord(raw) && Array.isArray(raw.skills) ? raw.skills.filter(isRecord) : []
        const named = skills
            .map((skill) => ({ name: text(skill.name), ...optionalText(skill.description) }))
            .filter((skill) => skill.name.length > 0)
        return { success: true, skills: named }
    } catch (error) {
        rethrowLogin(error)
        return nothingFound(error, { skills: [] }) as unknown as SkillsResponse
    }
}

export async function nativeGetSlashCommands(
    t: CoreNativeTransport,
    sessionId: string,
    options?: { signal?: AbortSignal }
): Promise<SlashCommandsResponse> {
    try {
        const raw = await t.request('GET', sessionPath(sessionId, 'slash-commands'), { signal: options?.signal })
        const commands = isRecord(raw) && Array.isArray(raw.commands) ? raw.commands.filter(isRecord) : []
        const shaped = commands
            .filter((command) => text(command.name).length > 0)
            .map((command) => ({
                name: text(command.name),
                ...optionalText(command.description),
                source: ['user', 'plugin', 'project'].includes(text(command.source)) ? text(command.source) : 'project',
                ...(text(command.content).length > 0 ? { content: text(command.content) } : {}),
                ...(text(command.pluginName).length > 0 ? { pluginName: text(command.pluginName) } : {})
            }))
        return { success: true, commands: shaped } as unknown as SlashCommandsResponse
    } catch (error) {
        rethrowLogin(error)
        return nothingFound(error, { commands: [] }) as unknown as SlashCommandsResponse
    }
}

export async function nativeListSessionDirectory(
    t: CoreNativeTransport,
    sessionId: string,
    path?: string,
    options?: { signal?: AbortSignal }
): Promise<ListDirectoryResponse> {
    try {
        const raw = await t.request('GET', sessionPath(sessionId, 'directory'), {
            query: path ? { path } : {},
            signal: options?.signal
        })
        return {
            success: true,
            entries: directoryEntries(isRecord(raw) ? raw.entries : [], true)
        } as unknown as ListDirectoryResponse
    } catch (error) {
        rethrowLogin(error)
        return nothingFound(error, { entries: [] }) as unknown as ListDirectoryResponse
    }
}

export async function nativeSearchSessionFiles(
    t: CoreNativeTransport,
    sessionId: string,
    query: string,
    limit?: number,
    signal?: AbortSignal
): Promise<FileSearchResponse> {
    const params: Record<string, string | number | undefined> = {}
    if (query) params.query = query
    if (limit !== undefined) params.limit = limit
    try {
        const raw = await t.request('GET', sessionPath(sessionId, 'files'), { query: params, signal })
        let cwd: string | null = null
        try {
            const sessionRaw = await t.request('GET', `/api/v1/sessions/${enc(sessionId)}`, { signal })
            const session = isRecord(sessionRaw) && isRecord(sessionRaw.session) ? sessionRaw.session : sessionRaw
            cwd = isRecord(session) && typeof session.cwd === 'string' ? session.cwd : null
        } catch {
            cwd = null
        }
        return {
            success: true,
            files: fileItems(isRecord(raw) ? raw.paths : [], cwd),
            pathSearch: true
        }
    } catch (error) {
        rethrowLogin(error)
        return nothingFound(error, { files: [], pathSearch: true }) as unknown as FileSearchResponse
    }
}

export async function nativeReadSessionFile(
    t: CoreNativeTransport,
    sessionId: string,
    path: string,
    options?: { signal?: AbortSignal }
): Promise<FileReadResponse> {
    if (!path) return { success: false, error: 'path is required', code: 'invalid_request' }
    try {
        const raw = await t.request('GET', sessionPath(sessionId, 'file'), {
            query: { path },
            signal: options?.signal
        })
        const file = isRecord(raw) && isRecord(raw.file) ? raw.file : null
        if (!file) return { success: false, error: 'The machine answered without a file', code: 'invalid_answer' }
        if (text(file.encoding) === 'base64') {
            return { success: false, error: 'The file is not text', code: 'binary_file' }
        }
        return {
            success: true,
            content: text(file.content),
            size: typeof file.size === 'number' ? file.size : text(file.content).length,
            ...(typeof file.modifiedAt === 'number' ? { modified: file.modifiedAt } : {}),
            ...(file.truncated === true ? { truncated: true } : {})
        } as unknown as FileReadResponse
    } catch (error) {
        rethrowLogin(error)
        return refused(error) as unknown as FileReadResponse
    }
}

async function gitOutput(
    t: CoreNativeTransport,
    sessionId: string,
    tail: string,
    query: Record<string, string>,
    options?: { signal?: AbortSignal }
): Promise<GitCommandResponse> {
    try {
        const raw = await t.request('GET', sessionPath(sessionId, tail), { query, signal: options?.signal })
        const git = isRecord(raw) && isRecord(raw.git) ? raw.git : {}
        return { success: true, stdout: text(git.output), stderr: '', exitCode: 0 }
    } catch (error) {
        rethrowLogin(error)
        if (cannotAsk(error)) return { success: true, stdout: '', stderr: '', exitCode: 0 }
        return {
            success: false,
            stdout: '',
            stderr: coreNativeErrorMessage(error),
            exitCode: errorCode(error) === 'local_not_a_repository' ? 128 : 1
        }
    }
}

export async function nativeGitStatus(
    t: CoreNativeTransport,
    sessionId: string,
    options?: { signal?: AbortSignal }
): Promise<GitCommandResponse> {
    return gitOutput(t, sessionId, 'git', {}, options)
}

export async function nativeGitDiffNumstat(
    t: CoreNativeTransport,
    sessionId: string,
    staged: boolean,
    options?: { signal?: AbortSignal }
): Promise<GitCommandResponse> {
    return gitOutput(t, sessionId, 'git/numstat', { staged: staged ? 'true' : 'false' }, options)
}

export async function nativeGitDiffFile(
    t: CoreNativeTransport,
    sessionId: string,
    path: string,
    staged: boolean | undefined,
    options?: { signal?: AbortSignal }
): Promise<GitCommandResponse> {
    if (!path) return { success: false, stdout: '', stderr: 'path is required', exitCode: 2 }
    const query: Record<string, string> = { path }
    if (staged === true || staged === false) query.staged = staged ? 'true' : 'false'
    try {
        const raw = await t.request('GET', sessionPath(sessionId, 'git/diff'), { query, signal: options?.signal })
        const git = isRecord(raw) && isRecord(raw.git) ? raw.git : {}
        return { success: true, stdout: text(git.diff), stderr: '', exitCode: 0 }
    } catch (error) {
        rethrowLogin(error)
        return nothingFound(error, { stdout: '', stderr: '', exitCode: 0 }) as unknown as GitCommandResponse
    }
}

export async function nativeListMachineDirectory(
    t: CoreNativeTransport,
    machineId: string,
    path: string,
    includeHidden: boolean
): Promise<MachineListDirectoryResponse> {
    const trimmed = path.trim() ? path.trim() : '~'
    try {
        const raw = await t.request('GET', `/api/v1/machines/${enc(machineId)}/directory`, { query: { path: trimmed } })
        return {
            success: true,
            entries: directoryEntries(isRecord(raw) ? raw.entries : [], includeHidden)
        } as unknown as MachineListDirectoryResponse
    } catch (error) {
        rethrowLogin(error)
        return nothingFound(error, { entries: [] }) as unknown as MachineListDirectoryResponse
    }
}

export async function nativeCheckMachinePathsExists(
    t: CoreNativeTransport,
    machineId: string,
    paths: string[]
): Promise<MachinePathsExistsResponse> {
    const valid = Array.isArray(paths)
        ? paths.filter((path): path is string => typeof path === 'string' && path.length > 0).slice(0, 1000)
        : []
    const exists: Record<string, boolean> = {}
    for (const path of valid) {
        try {
            const raw = await t.request('GET', `/api/v1/machines/${enc(machineId)}/paths/exists`, { query: { path } })
            exists[path] = isRecord(raw) && raw.exists === true
        } catch (error) {
            rethrowLogin(error)
            exists[path] = false
        }
    }
    return { exists }
}
