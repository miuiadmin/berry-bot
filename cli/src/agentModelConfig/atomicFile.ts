import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { withSettingsFileLock } from '@berry/protocol/settingsFileLock'

const DEFAULT_MAX_BACKUPS = 5

export function sha256Hex(content: string | Buffer): string {
    return createHash('sha256').update(content).digest('hex')
}

export type ResolvedWritableTarget = {
    exists: boolean
    resolvedPath: string
    mode: number
}

/**
 * Resolve a target config file path before locking/writing:
 * - Non-existent file -> writable at original path with mode 0o600
 * - Regular file -> writable at original path preserving its mode
 * - Symlink -> follow via realpath; fail closed if dangling or non-regular
 * - Directory / FIFO / socket -> fail closed
 */
export async function resolveWritableTarget(filePath: string): Promise<ResolvedWritableTarget> {
    let lst
    try {
        lst = await lstat(filePath)
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code === 'ENOENT') {
            return { exists: false, resolvedPath: filePath, mode: 0o600 }
        }
        throw error
    }

    if (lst.isSymbolicLink()) {
        let targetPath: string
        try {
            targetPath = await realpath(filePath)
        } catch {
            throw new Error(`Refusing to write to dangling symlink: ${filePath}`)
        }
        const targetStat = await stat(targetPath)
        if (!targetStat.isFile()) {
            throw new Error(`Symlink target is not a regular file: ${targetPath}`)
        }
        return {
            exists: true,
            resolvedPath: targetPath,
            mode: targetStat.mode & 0o777,
        }
    }

    if (!lst.isFile()) {
        throw new Error(`Target path is not a regular file: ${filePath}`)
    }

    return {
        exists: true,
        resolvedPath: filePath,
        mode: lst.mode & 0o777,
    }
}

async function ensureFirstWriteBackup(
    resolvedPath: string,
    content: Buffer,
    backupDir: string
): Promise<void> {
    const firstDir = join(backupDir, 'first-write')
    await mkdir(firstDir, { recursive: true, mode: 0o700 })
    const pathHash = sha256Hex(resolvedPath).slice(0, 12)
    const safeName = basename(resolvedPath).replace(/[^a-zA-Z0-9._-]/g, '_')
    const firstPath = join(firstDir, `${pathHash}-${safeName}.orig`)
    try {
        await writeFile(firstPath, content, { mode: 0o600, flag: 'wx' })
        await chmod(firstPath, 0o600)
        await writeFile(`${firstPath}.source`, `${resolvedPath}\n`, { mode: 0o600, flag: 'wx' }).catch(() => undefined)
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
            throw error
        }
    }
}

async function createBackupFile(
    resolvedPath: string,
    content: Buffer,
    backupDir: string,
    maxKeep = DEFAULT_MAX_BACKUPS
): Promise<string> {
    await ensureFirstWriteBackup(resolvedPath, content, backupDir)
    await mkdir(backupDir, { recursive: true, mode: 0o700 })
    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
    const safeName = basename(resolvedPath).replace(/[^a-zA-Z0-9._-]/g, '_')
    const backupPath = join(backupDir, `${stamp}-${safeName}.bak`)
    await writeFile(backupPath, content, { mode: 0o600 })
    await chmod(backupPath, 0o600)

    // Prune older backups, keeping the newest `maxKeep` files.
    const entries = await readdir(backupDir).catch(() => [])
    const bakFiles = entries.filter((name) => name.endsWith('.bak')).sort().reverse()
    for (const stale of bakFiles.slice(maxKeep)) {
        await unlink(join(backupDir, stale)).catch(() => undefined)
    }

    return backupPath
}

async function atomicWriteBytes(targetPath: string, data: Buffer | string, mode: number): Promise<void> {
    const dir = dirname(targetPath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmpPath = join(dir, `.${basename(targetPath)}.berry-bot-tmp-${randomUUID()}`)
    try {
        await writeFile(tmpPath, data, { mode })
        await chmod(tmpPath, mode)
        await rename(tmpPath, targetPath)
    } catch (error) {
        await unlink(tmpPath).catch(() => undefined)
        throw error
    }
}

export type AtomicTransformResult<TMeta> = {
    nextText: string
    changed: boolean
    verify: (readBackText: string) => void
    meta: TMeta
}

export type AtomicUpdateFileOptions<TMeta> = {
    filePath: string
    backupDir: string
    dryRun?: boolean
    maxBackups?: number
    /** Test hook invoked right before the TOCTOU re-read. */
    beforeToctouCheckForTests?: () => Promise<void> | void
    transform: (beforeText: string | null) => AtomicTransformResult<TMeta>
}

export type AtomicUpdateFileResult<TMeta> = {
    written: boolean
    resolvedPath: string
    backupPath?: string
    beforeHash: string | null
    afterHash: string | null
    meta: TMeta
}

/**
 * Safe atomic file update pipeline:
 * 1. Resolve symlinks (fail-closed on dangling / non-regular targets)
 * 2. Acquire cross-process exclusive lock (`withSettingsFileLock`)
 * 3. Read current file + hash
 * 4. Compute transform (pure)
 * 5. If dryRun or unchanged -> return without touching disk
 * 6. Save backup (0o600, keep last 5)
 * 7. TOCTOU re-read check right before writing
 * 8. Write same-dir temp file + preserve permissions + atomic rename
 * 9. Read back from disk and run deep `verify`; on failure, restore backup
 */
export async function atomicUpdateFile<TMeta>(
    options: AtomicUpdateFileOptions<TMeta>
): Promise<AtomicUpdateFileResult<TMeta>> {
    const target = await resolveWritableTarget(options.filePath)
    const dir = dirname(target.resolvedPath)
    if (!options.dryRun) {
        await mkdir(dir, { recursive: true, mode: 0o700 })
    }

    const execute = async (): Promise<AtomicUpdateFileResult<TMeta>> => {
        let beforeBuf: Buffer | null = null
        let existsNow = target.exists
        let mode = target.mode
        try {
            beforeBuf = await readFile(target.resolvedPath)
            const st = await stat(target.resolvedPath)
            existsNow = true
            mode = st.mode & 0o777
        } catch (error) {
            const code = (error as NodeJS.ErrnoException)?.code
            if (code === 'ENOENT') {
                beforeBuf = null
                existsNow = false
                mode = 0o600
            } else {
                throw error
            }
        }

        const beforeText = beforeBuf !== null ? beforeBuf.toString('utf8') : null
        const beforeHash = beforeBuf !== null ? sha256Hex(beforeBuf) : null
        const transformed = options.transform(beforeText)

        if (options.dryRun || !transformed.changed) {
            return {
                written: false,
                resolvedPath: target.resolvedPath,
                beforeHash,
                afterHash: beforeHash,
                meta: transformed.meta,
            }
        }

        let backupPath: string | undefined
        if (existsNow && beforeBuf !== null) {
            backupPath = await createBackupFile(
                target.resolvedPath,
                beforeBuf,
                options.backupDir,
                options.maxBackups ?? DEFAULT_MAX_BACKUPS
            )
        }

        if (options.beforeToctouCheckForTests) {
            await options.beforeToctouCheckForTests()
        }

        // TOCTOU check: verify disk contents still match what we transformed.
        let currentHash: string | null = null
        try {
            const currentBuf = await readFile(target.resolvedPath)
            currentHash = sha256Hex(currentBuf)
        } catch (error) {
            const code = (error as NodeJS.ErrnoException)?.code
            if (code !== 'ENOENT') throw error
            currentHash = null
        }
        if (currentHash !== beforeHash) {
            throw new Error(`Target file changed concurrently during update (TOCTOU mismatch): ${target.resolvedPath}`)
        }

        await atomicWriteBytes(target.resolvedPath, Buffer.from(transformed.nextText, 'utf8'), mode)

        try {
            const readBackBuf = await readFile(target.resolvedPath)
            const readBackText = readBackBuf.toString('utf8')
            transformed.verify(readBackText)
            return {
                written: true,
                resolvedPath: target.resolvedPath,
                ...(backupPath ? { backupPath } : {}),
                beforeHash,
                afterHash: sha256Hex(readBackBuf),
                meta: transformed.meta,
            }
        } catch (verifyError) {
            // Restore original file from backup if post-write verification fails.
            if (beforeBuf !== null) {
                await atomicWriteBytes(target.resolvedPath, beforeBuf, mode).catch(() => undefined)
            } else {
                await unlink(target.resolvedPath).catch(() => undefined)
            }
            throw verifyError
        }
    }

    if (options.dryRun) {
        return await execute()
    }

    return await withSettingsFileLock(target.resolvedPath, execute)
}
