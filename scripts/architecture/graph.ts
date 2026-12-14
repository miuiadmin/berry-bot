import { posix as path } from 'node:path'
import { isBuiltin } from 'node:module'
// Bun's isolated linker installs the compiler in the CLI workspace, not at root.
import ts from '../../cli/node_modules/typescript/lib/typescript.js'

export type Workspace = {
    dir: string
    name: string
    main?: string
    exports?: Record<string, string | { default?: string, import?: string }>
}
type Graph = Map<string, Set<string>>

export function source(file: string) {
    return /\.[cm]?tsx?$/.test(file)
        && !/(?:^|\/)(?:__tests__|__fixtures__|__mocks__|tests?|fixtures|generated|__generated__|dist|build|coverage|node_modules)\//.test(file)
        && !/(?:^|\/)(?:testHelpers|testUtils)(?:\/|\.)/.test(file)
        && !/\.(?:test|spec|stories|generated|gen|d)\.[cm]?tsx?$/.test(file)
}

function imports(file: string, text: string) {
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest)
    const specs = new Set<string>()
    function add(arg?: ts.Node) {
        if (arg && ts.isStringLiteralLike(arg)) specs.add(arg.text)
    }
    function visit(node: ts.Node) {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier)
        if (ts.isExternalModuleReference(node)) add(node.expression)
        if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal)
        if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
            || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) add(node.arguments[0])
        ts.forEachChild(node, visit)
    }
    visit(tree)
    return specs
}

function resolve(from: string, spec: string, workspaces: Workspace[], graph: Graph) {
    let base: string
    if (spec.startsWith('.')) base = path.join(path.dirname(from), spec)
    else if (spec.startsWith('@/')) base = path.join(from.split('/')[0], 'src', spec.slice(2))
    else {
        const pkg = workspaces.find(w => spec === w.name || spec.startsWith(w.name + '/'))
        if (!pkg) return
        const sub = spec.slice(pkg.name.length + 1)
        const entry = pkg.exports?.[sub ? './' + sub : '.']
        const target = typeof entry === 'string' ? entry : entry?.import ?? entry?.default ?? (!sub && pkg.main)
        base = path.join(pkg.dir, target || (sub.startsWith('src/') ? sub : 'src/' + (sub || 'index')))
    }
    base = base.replace(/[?#].*$/, '').replace(/\.[cm]?jsx?$/, '')
    if (graph.has(base)) return base
    for (const prefix of [base, base + '/index']) {
        for (const ext of ['.ts', '.tsx', '.mts', '.cts']) {
            if (graph.has(prefix + ext)) return prefix + ext
        }
    }
}

// Tarjan: record edges, not just component membership. A new chord in an old
// cycle is a regression even when the component has exactly the same files.
function cycles(graph: Graph, issues: Set<string>) {
    const index = new Map<string, number>()
    const low = new Map<string, number>()
    const stack: string[] = []
    const active = new Set<string>()
    function visit(file: string) {
        const id = index.size
        index.set(file, id)
        low.set(file, id)
        stack.push(file)
        active.add(file)
        for (const to of graph.get(file)!) {
            if (!index.has(to)) {
                visit(to)
                low.set(file, Math.min(low.get(file)!, low.get(to)!))
            } else if (active.has(to)) low.set(file, Math.min(low.get(file)!, index.get(to)!))
        }
        if (low.get(file) !== id) return
        const component = new Set<string>()
        do {
            const item = stack.pop()!
            active.delete(item)
            component.add(item)
        } while (!component.has(file))
        for (const from of component) {
            for (const to of graph.get(from)!) {
                if (component.has(to)) issues.add(`cycle ${from} -> ${to}`)
            }
        }
    }
    for (const file of graph.keys()) if (!index.has(file)) visit(file)
}

const moduleRoot = (file: string) => file.match(/^(.+\/modules\/[^/]+)\//)?.[1]
const infrastructure = /\/(?:adapters?|infra|infrastructure|store|db|database|socket|transport|http|persistence|process|network|web)\//
const framework = /^(?:bun:|node:|(?:bun|socket\.io(?:-client)?|@socket\.io|hono|@hono|sqlite3?|better-sqlite3|drizzle-orm|@prisma|express|fastify|ws|axios|undici|react(?:-dom)?|@tanstack|electron|execa|cross-spawn|node-pty|pg|redis)(?:$|\/))/

export function analyze(files: Map<string, string>, workspaces: Workspace[]) {
    const graph: Graph = new Map()
    for (const file of files.keys()) if (source(file)) graph.set(file, new Set())
    const issues = new Set<string>()
    let edges = 0
    for (const [from, targets] of graph) {
        for (const spec of imports(from, files.get(from)!)) {
            const to = resolve(from, spec, workspaces, graph)
            if (from.includes('/domain/') && (to ? infrastructure.test(to) : isBuiltin(spec) || framework.test(spec))) {
                issues.add(`domain ${from} -> ${to ?? spec}`)
            }
            if (!to) continue
            targets.add(to)
            const owner = moduleRoot(to)
            if (owner && owner !== moduleRoot(from) && to !== owner + '/public.ts') {
                issues.add(`private ${from} -> ${to}`)
            }
        }
        edges += targets.size
    }
    cycles(graph, issues)
    return { files: graph.size, edges, issues }
}

export function regressions(current: Set<string>, ...baselines: Set<string>[]) {
    return [...current].filter(issue => baselines.some(base => !base.has(issue))).sort()
}
