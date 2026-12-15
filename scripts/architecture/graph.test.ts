import { test } from 'node:test'
import assert from 'node:assert/strict'
import { analyze, regressions, type Workspace } from './graph.ts'

const packages: Workspace[] = [
    { dir: 'hub', name: 'berry-hub', exports: { './startHub': { default: './src/startHub.ts' } } },
    { dir: 'shared', name: '@berry/protocol', exports: { '.': './src/index.ts', './wire': './src/wireFormat.ts' } }
]
const scan = (files: Record<string, string>) => analyze(new Map(Object.entries(files)), packages)

test('cross-workspace cycles include re-exports, dynamic imports and conditional exports', () => {
    const result = scan({
        'hub/src/startHub.ts': `export * from '@berry/protocol'`,
        'shared/src/index.ts': `import type { T } from '@berry/protocol/wire'`,
        'shared/src/wireFormat.ts': `const start = import('berry-hub/startHub')`
    })
    assert.equal(result.edges, 3)
    assert.equal(result.issues.size, 3)
    assert.ok(result.issues.has('cycle shared/src/wireFormat.ts -> hub/src/startHub.ts'))
})

test('new edge in an old SCC, self loop and reintroduced debt all fail', () => {
    const files = {
        'hub/src/a.ts': `import '@/b.js'`,
        'hub/src/b.tsx': `require('./c')`,
        'hub/src/c/index.ts': `export * from '../a'`
    }
    const old = scan(files).issues
    assert.equal(old.size, 3)
    const now = scan({ ...files, 'hub/src/a.ts': `import './b'; import './c'; import './a'` }).issues
    assert.deepEqual(regressions(now, old, now), ['cycle hub/src/a.ts -> hub/src/a.ts', 'cycle hub/src/a.ts -> hub/src/c/index.ts'])
    assert.deepEqual(regressions(old, old, new Set()), [...old].sort())
    assert.deepEqual(regressions(new Set(), old), [])
})

test('only public.ts crosses module boundaries; module identity includes workspace', () => {
    const result = scan({
        'hub/src/modules/a/public.ts': `export * from './domain/model'`,
        'hub/src/modules/a/domain/model.ts': '',
        'hub/src/modules/b/public.ts': `import '@/modules/a/public'; import '../a/domain/model'`,
        'shared/src/modules/a/public.ts': `type T = import('berry-hub/src/modules/a/domain/model').T`,
        'hub/src/main.ts': `import './modules/a/domain/model'`
    })
    assert.equal(result.edges, 5)
    assert.deepEqual(result.issues, new Set([
        'private hub/src/modules/b/public.ts -> hub/src/modules/a/domain/model.ts',
        'private shared/src/modules/a/public.ts -> hub/src/modules/a/domain/model.ts',
        'private hub/src/main.ts -> hub/src/modules/a/domain/model.ts'
    ]))
})

test('domain rejects local adapters, builtins and framework subpaths but allows pure libraries', () => {
    const from = 'hub/src/modules/a/domain/model.ts'
    const result = scan({
        [from]: `import '../adapters/sql'; import '@/infrastructure/db'; import 'bun:sqlite';
            import fs = require('node:fs/promises'); import 'hono/http-exception'; import 'socket.io-client';
            import 'zod'; import 'reactive'; // import 'node:http'`,
        'hub/src/modules/a/adapters/sql.ts': `import 'bun:sqlite'`,
        'hub/src/infrastructure/db.ts': ''
    })
    assert.deepEqual(result.issues, new Set(['hub/src/modules/a/adapters/sql.ts', 'hub/src/infrastructure/db.ts',
        'bun:sqlite', 'node:fs/promises', 'hono/http-exception', 'socket.io-client'].map(to => `domain ${from} -> ${to}`)))
})

test('exclude tests and generated files without dropping production TSX', () => {
    const ignored = ['a.test.ts', 'a.spec.tsx', 'tests/a.ts', '__tests__/a.ts', 'generated/a.ts', 'a.generated.ts', 'a.d.ts', 'a.gen.ts']
    const result = scan({
        ...Object.fromEntries(ignored.map(name => ['hub/src/domain/' + name, `import 'fs'`])),
        'hub/src/domain/view.tsx': `import 'react'; const x = <div/>`
    })
    assert.equal(result.files, 1)
    assert.deepEqual([...result.issues], ['domain hub/src/domain/view.tsx -> react'])
})
