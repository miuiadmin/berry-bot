import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isWorkbenchBinary, resolveBerryHomeDir } from './compatibility'

describe('berry-bot paths', () => {
    it('uses BERRY_HOME and otherwise ~/.berry-bot', () => {
        const home = mkdtempSync(join(tmpdir(), 'berry-bot-home-'))
        try {
            expect(resolveBerryHomeDir({}, home)).toBe(join(home, '.berry-bot'))
            expect(resolveBerryHomeDir({ BERRY_HOME: '~/new' }, home)).toBe(join(home, 'new'))
        } finally {
            rmSync(home, { recursive: true, force: true })
        }
    })

    it('distinguishes the independent Berry agent from the berry-bot workbench', () => {
        expect(isWorkbenchBinary('/opt/berry-bot/bin/berry acp', 'berry')).toBe(false)
        expect(isWorkbenchBinary('/usr/bin/berry-bot runner', 'berry-bot')).toBe(true)
    })
})
