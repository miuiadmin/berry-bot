import { resolveBerryHomeDir } from '@/runtime/compatibility'
import { afterEach, describe, expect, it } from 'vitest'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { defaultBotHomeRoots } from './botHomeRoots'

describe('defaultBotHomeRoots', () => {
    const before = process.env.BERRY_HOME

    afterEach(() => {
        if (before === undefined) delete process.env.BERRY_HOME
        else process.env.BERRY_HOME = before
    })

    it('is ~/.berry-bot/bots of the given home, plus bots under the runner\'s own BERRY_HOME', () => {
        delete process.env.BERRY_HOME
        const own = join(homedir(), '.berry-bot', 'bots')
        // With the default BERRY_HOME the runner's own folder is the real home's.
        const active = join(resolveBerryHomeDir(), 'bots')
        expect(defaultBotHomeRoots(homedir())).toEqual([...new Set([own, active])])
        expect(defaultBotHomeRoots('/home/ops')).toEqual([...new Set(['/home/ops/.berry-bot/bots', active])])

        process.env.BERRY_HOME = '/srv/berry-bot-home'
        expect(defaultBotHomeRoots('/home/ops')).toEqual(['/home/ops/.berry-bot/bots', '/srv/berry-bot-home/bots'])
        expect(defaultBotHomeRoots(homedir())).toEqual([own, '/srv/berry-bot-home/bots'])
    })

    it('expands a leading ~ of BERRY_HOME the way the runner does', () => {
        process.env.BERRY_HOME = '~/elsewhere'
        expect(defaultBotHomeRoots('/home/ops')).toContain(join(homedir(), 'elsewhere', 'bots'))
    })
})
