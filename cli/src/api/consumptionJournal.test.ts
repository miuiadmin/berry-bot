import { expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConsumptionJournal } from './consumptionJournal'

it('recovers consumed IDs after lost ACK, scoped to Core, account and session generation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'berry-consumed-'))
    try {
        const open = (ns = 'test', created = 1, core = 'local') => new ConsumptionJournal(dir, core, ns, 's', created)
        const first = open()
        first.record('../../id', { steered: true })
        first.record('second', {})
        expect(open('other').restore().size).toBe(0)
        expect(open('test', 2).restore().size).toBe(0)
        expect(open('test', 1, 'elsewhere').restore().size).toBe(0)
        const restart = open()
        expect(restart.restore().get('../../id')).toEqual({ steered: true })
        restart.confirm('../../id')
        expect([...open().restore().keys()]).toEqual(['second'])
    } finally { rmSync(dir, { recursive: true, force: true }) }
})
