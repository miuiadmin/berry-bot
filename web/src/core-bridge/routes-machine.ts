/**
 * What a session's machine does for the page: the skills and the slash
 * commands its working directory offers, a directory of the machine, a file
 * read, the files found by name and the working tree's Git state — and, for
 * a machine, a directory of it and whether a path is there.
 *
 * The hub decides who may ask and the machine's runner does the work
 * (`/api/v1/sessions/{id}/…`, `/api/v1/machines/{id}/…`); this module only
 * puts the hub's answer into the shapes the old page reads. Git is passed on
 * as Git printed it, because the page reads that text itself
 * (`lib/gitParsers`).
 *
 * The page expects a machine's refusal as its legacy envelope
 * (`{success:false, error}`, HTTP 200), not as a failed request — so that is
 * what a refusal becomes here. A lost login (401) is still a failed request.
 */

import { CoreBridgeError, isRecord } from './index'
import { coreRequest, parseBodyObject } from './routes-helpers'
import type { HandlerResult, RouteContext, RouteDef } from './routes-helpers'

const ID = '([^/]+)'
const enc = encodeURIComponent

function text(value: unknown): string {
    return typeof value === 'string' ? value : ''
}

function optionalText(value: unknown): { [key: string]: string } {
    return typeof value === 'string' && value.length > 0 ? { description: value } : {}
}

function message(error: unknown): string {
    if (error instanceof CoreBridgeError) return error.hubMessage ?? error.message
    return error instanceof Error ? error.message : String(error)
}

function code(error: unknown): string {
    return error instanceof CoreBridgeError ? error.code : 'machine_unavailable'
}

/** A refusal that is not a lost login is rethrown; one that is, is the page's answer to give. */
function rethrowLogin(error: unknown): void {
    if (error instanceof CoreBridgeError && error.status === 401) throw error
}

function refused(error: unknown, extra: Record<string, unknown> = {}): HandlerResult {
    return { body: { success: false, error: message(error), code: code(error), ...extra } }
}

/** Whether the fault is the machine's absence — its runner is away, predates `hub.local`, or did not answer — rather than what was asked of it. */
function cannotAsk(error: unknown): boolean {
    const why = code(error)
    return why === 'method_not_found' || why === 'runner_unavailable' || why === 'timeout'
}

/** A machine that cannot be asked answers as the bridge did before it had a machine to ask: nothing found, nothing wrong. */
function nothingFound(error: unknown, empty: Record<string, unknown>): HandlerResult {
    return cannotAsk(error) ? { body: { success: true, ...empty } } : refused(error)
}

const sessionPath = (ctx: RouteContext, tail: string): string =>
    `/api/v1/sessions/${enc(ctx.params[0]!)}/${tail}`

/** A hub directory entry in the page's shape (`DirectoryEntry`, plus the repository mark). */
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

/** The files a search found, as the page's items: the name, the path under the session's directory, and the full one. */
function fileItems(paths: unknown, cwd: string | null): Array<Record<string, unknown>> {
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

async function gitOutput(ctx: RouteContext, tail: string, query: Record<string, string>): Promise<HandlerResult> {
    try {
        const raw = await coreRequest(ctx, 'GET', sessionPath(ctx, tail), { query })
        const git = isRecord(raw) && isRecord(raw.git) ? raw.git : {}
        return { body: { success: true, stdout: text(git.output), stderr: '', exitCode: 0 } }
    } catch (error) {
        rethrowLogin(error)
        if (cannotAsk(error)) return { body: { success: true, stdout: '', stderr: '', exitCode: 0 } }
        // Git's own exit code for "not a repository" is 128; the page shows the text.
        return {
            body: {
                success: false,
                stdout: '',
                stderr: message(error),
                exitCode: code(error) === 'local_not_a_repository' ? 128 : 1
            }
        }
    }
}

export const machineRoutes: RouteDef[] = [
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/skills$`),
        name: 'getSkills',
        handler: async (ctx) => {
            try {
                const raw = await coreRequest(ctx, 'GET', sessionPath(ctx, 'skills'))
                const skills = isRecord(raw) && Array.isArray(raw.skills) ? raw.skills.filter(isRecord) : []
                const named = skills
                    .map((skill) => ({ name: text(skill.name), ...optionalText(skill.description) }))
                    .filter((skill) => skill.name.length > 0)
                return { body: { success: true, skills: named } }
            } catch (error) {
                rethrowLogin(error)
                return nothingFound(error, { skills: [] })
            }
        }
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/slash-commands$`),
        name: 'getSlashCommands',
        handler: async (ctx) => {
            try {
                const raw = await coreRequest(ctx, 'GET', sessionPath(ctx, 'slash-commands'))
                const commands = isRecord(raw) && Array.isArray(raw.commands) ? raw.commands.filter(isRecord) : []
                const shaped = commands
                    .filter((command) => text(command.name).length > 0)
                    .map((command) => ({
                        name: text(command.name),
                        ...optionalText(command.description),
                        source: ['user', 'plugin', 'project'].includes(text(command.source))
                            ? text(command.source)
                            : 'project',
                        ...(text(command.content).length > 0 ? { content: text(command.content) } : {}),
                        ...(text(command.pluginName).length > 0 ? { pluginName: text(command.pluginName) } : {})
                    }))
                return { body: { success: true, commands: shaped } }
            } catch (error) {
                rethrowLogin(error)
                return nothingFound(error, { commands: [] })
            }
        }
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/directory$`),
        name: 'listSessionDirectory',
        handler: async (ctx) => {
            const path = ctx.query.get('path')
            try {
                const raw = await coreRequest(ctx, 'GET', sessionPath(ctx, 'directory'), {
                    query: path ? { path } : {}
                })
                return { body: { success: true, entries: directoryEntries(isRecord(raw) ? raw.entries : [], true) } }
            } catch (error) {
                rethrowLogin(error)
                return nothingFound(error, { entries: [] })
            }
        }
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/files$`),
        name: 'searchSessionFiles',
        handler: async (ctx) => {
            const sessionId = ctx.params[0]!
            const query: Record<string, string> = {}
            const search = ctx.query.get('query')
            if (search) query.query = search
            const limit = ctx.query.get('limit')
            if (limit) query.limit = limit
            try {
                const raw = await coreRequest(ctx, 'GET', sessionPath(ctx, 'files'), { query })
                const cwd = ctx.facade.ensureBridge(ctx.token).getSessionDto(sessionId)?.cwd ?? null
                return {
                    body: {
                        success: true,
                        files: fileItems(isRecord(raw) ? raw.paths : [], cwd),
                        pathSearch: true
                    }
                }
            } catch (error) {
                rethrowLogin(error)
                return nothingFound(error, { files: [], pathSearch: true })
            }
        }
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/file$`),
        name: 'readSessionFile',
        handler: async (ctx) => {
            const path = ctx.query.get('path') ?? ''
            if (!path) return { body: { success: false, error: 'path is required', code: 'invalid_request' } }
            try {
                const raw = await coreRequest(ctx, 'GET', sessionPath(ctx, 'file'), { query: { path } })
                const file = isRecord(raw) && isRecord(raw.file) ? raw.file : null
                if (!file) return { body: { success: false, error: 'The machine answered without a file', code: 'invalid_answer' } }
                if (text(file.encoding) === 'base64') {
                    return { body: { success: false, error: 'The file is not text', code: 'binary_file' } }
                }
                return {
                    body: {
                        success: true,
                        content: text(file.content),
                        size: typeof file.size === 'number' ? file.size : text(file.content).length,
                        ...(typeof file.modifiedAt === 'number' ? { modified: file.modifiedAt } : {}),
                        ...(file.truncated === true ? { truncated: true } : {})
                    }
                }
            } catch (error) {
                rethrowLogin(error)
                return refused(error)
            }
        }
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/git-status$`),
        name: 'getGitStatus',
        handler: (ctx) => gitOutput(ctx, 'git', {})
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/git-diff-numstat$`),
        name: 'getGitDiffNumstat',
        handler: (ctx) => gitOutput(ctx, 'git/numstat', { staged: ctx.query.get('staged') === 'true' ? 'true' : 'false' })
    },
    {
        method: 'GET',
        pattern: new RegExp(`^/api/sessions/${ID}/git-diff-file$`),
        name: 'getGitDiffFile',
        handler: async (ctx) => {
            const path = ctx.query.get('path') ?? ''
            if (!path) return { body: { success: false, stdout: '', stderr: 'path is required', exitCode: 2 } }
            const query: Record<string, string> = { path }
            const staged = ctx.query.get('staged')
            if (staged === 'true' || staged === 'false') query.staged = staged
            try {
                const raw = await coreRequest(ctx, 'GET', sessionPath(ctx, 'git/diff'), { query })
                const git = isRecord(raw) && isRecord(raw.git) ? raw.git : {}
                return { body: { success: true, stdout: text(git.diff), stderr: '', exitCode: 0 } }
            } catch (error) {
                rethrowLogin(error)
                return nothingFound(error, { stdout: '', stderr: '', exitCode: 0 })
            }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/machines/${ID}/list-directory$`),
        name: 'listMachineDirectory',
        handler: async (ctx) => {
            const body = parseBodyObject(ctx.req)
            const path = typeof body.path === 'string' && body.path.trim() ? body.path.trim() : '~'
            const includeHidden = body.includeHidden === true
            try {
                const raw = await coreRequest(ctx, 'GET', `/api/v1/machines/${enc(ctx.params[0]!)}/directory`, {
                    query: { path }
                })
                return { body: { success: true, entries: directoryEntries(isRecord(raw) ? raw.entries : [], includeHidden) } }
            } catch (error) {
                rethrowLogin(error)
                return nothingFound(error, { entries: [] })
            }
        }
    },
    {
        method: 'POST',
        pattern: new RegExp(`^/api/machines/${ID}/paths/exists$`),
        name: 'checkMachinePathsExists',
        handler: async (ctx) => {
            const body = parseBodyObject(ctx.req)
            const paths = Array.isArray(body.paths)
                ? body.paths.filter((path): path is string => typeof path === 'string' && path.length > 0).slice(0, 1000)
                : []
            const exists: Record<string, boolean> = {}
            for (const path of paths) {
                try {
                    const raw = await coreRequest(ctx, 'GET', `/api/v1/machines/${enc(ctx.params[0]!)}/paths/exists`, {
                        query: { path }
                    })
                    exists[path] = isRecord(raw) && raw.exists === true
                } catch (error) {
                    rethrowLogin(error)
                    exists[path] = false
                }
            }
            return { body: { exists } }
        }
    }
]
