import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { analyze, regressions, source, type Workspace } from './graph.ts'

const anchor = '809fa30fec2ed110815d29659163445817b18b54'
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 << 20 })

// Read immutable blobs in one process. Never check out a ref over a dirty tree,
// and never use current package exports to reconstruct historical edges.
function blobs(ref: string, paths: string[]) {
    const data = execFileSync('git', ['cat-file', '--batch'], {
        input: paths.map(file => `${ref}:${file}\n`).join(''), maxBuffer: 256 << 20
    })
    let offset = 0
    return paths.map(file => {
        const end = data.indexOf(10, offset)
        const match = / blob (\d+)$/.exec(data.toString('utf8', offset, end))
        if (!match) throw new Error(`Missing blob ${ref}:${file}`)
        offset = end + 1 + Number(match[1]) + 1
        return data.toString('utf8', end + 1, offset - 1)
    })
}

function scan(ref?: string) {
    const manifest = (file: string) => JSON.parse(ref ? git('show', `${ref}:${file}`) : readFileSync(file, 'utf8'))
    const roots: string[] = manifest('package.json').workspaces
    const packages: Workspace[] = roots.map(dir => ({ ...manifest(`${dir}/package.json`), dir }))
    const listing = ref ? git('ls-tree', '-rz', '--name-only', ref)
        : git('ls-files', '-z', '--cached', '--others', '--exclude-standard')
    const paths = listing.split('\0').filter(file => source(file) && roots.some(dir => file.startsWith(`${dir}/src/`))
        && (ref || (existsSync(file) && lstatSync(file).isFile())))
    const texts = ref ? blobs(ref, paths) : paths.map(file => readFileSync(file, 'utf8'))
    const result = analyze(new Map(paths.map((file, i) => [file, texts[i]])), packages)
    const requiredRoots = roots.filter(dir => ['cli', 'hub', 'shared', 'web', 'relay'].includes(dir))
    for (const required of requiredRoots) {
        if (!paths.some(file => file.startsWith(required + '/src/'))) throw new Error(`No sources: ${required}`)
    }
    if (!result.edges) throw new Error('Empty import graph')
    const counts = ['cycle', 'private', 'domain'].map(kind =>
        [...result.issues].filter(issue => issue.startsWith(kind + ' ')).length)
    if (ref === anchor && (result.files < 1000 || result.edges < 5000 || !counts[0] || !counts[1])) {
        throw new Error('Incomplete RFC 001 reference graph at 809fa30')
    }
    console.log(`${ref ?? 'worktree'}: ${result.files} files, ${result.edges} edges, ${result.issues.size} violations (cycle/private/domain: ${counts.join('/')})`)
    return result.issues
}

// Intersection: neither a newly committed violation nor a previously fixed one
// can enter the allowance. CI supplies the PR base / pre-push SHA, not merge HEAD.
const base = process.env.ARCHITECTURE_BASE || 'HEAD'
if (!/^(HEAD|[a-f0-9]{40})$/.test(base)) throw new Error('Expected a commit SHA')
const refs = new Set([anchor, git('rev-parse', '--verify', `${base}^{commit}`).trim()])
const historical = [...refs].map(scan)
const added = regressions(scan(), ...historical)
if (added.length) {
    console.error(`RFC 001: ${added.length} new violation(s)\n${added.join('\n')}`)
    process.exitCode = 1
}
