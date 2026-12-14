import { describe, expect, it, mock, spyOn } from 'bun:test'
import { HappyBot } from './bot'
import type { SyncEngine } from '../sync/syncEngine'
import type { Store } from '../store'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function createFakeStore(): Store {
    return {
        users: {
            getUsersByPlatformAndNamespace: () => [],
            getUser: () => null
        }
    } as unknown as Store
}

function createBot() {
    const bot = new HappyBot({
        syncEngine: {} as unknown as SyncEngine,
        botToken: '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11',
        publicUrl: 'https://example.com',
        store: createFakeStore()
    })
    return bot
}

describe('HappyBot.start', () => {
    it('logs error and resets isRunning when polling fails', async () => {
        const bot = createBot()
        const innerBot = bot.getBot()

        // Override bot.start to simulate a polling failure
        innerBot.start = mock((): Promise<void> => Promise.reject(new Error('Network failure')))

        const errorSpy = spyOn(console, 'error').mockImplementation(() => {})

        await bot.start()
        // Allow microtask (.catch handler) to run
        await sleep(10)

        expect(errorSpy).toHaveBeenCalledWith(
            '[Berry Bot] Telegram bot polling failed:',
            'Network failure'
        )

        // isRunning should be reset, so start() should work again
        await bot.start()
        expect(innerBot.start).toHaveBeenCalledTimes(2)

        errorSpy.mockRestore()
    })

    it('does not call bot.start twice when already running', async () => {
        const bot = createBot()
        const innerBot = bot.getBot()

        // Simulate a long-running polling that never resolves
        innerBot.start = mock((): Promise<void> => new Promise(() => {}))

        await bot.start()
        await bot.start() // second call should be no-op

        expect(innerBot.start).toHaveBeenCalledTimes(1)
    })
})

describe('HappyBot hub alerts', () => {
    it('says something of the hub itself to every chat bound to the bot in the default namespace — the scope the relay knows machines in — as a plain message; a chat that cannot be reached is said on the console and the others are asked all the same', async () => {
        const users = [
            { platformUserId: '101', namespace: 'default' },
            { platformUserId: '102', namespace: 'default' },
            { platformUserId: '102', namespace: 'team' },
            { platformUserId: '103', namespace: 'team' },
            { platformUserId: 'not-a-number', namespace: 'default' },
        ]
        const store = {
            users: {
                getUsersByPlatformAndNamespace: (platform: string, namespace: string) => (platform === 'telegram' && namespace === 'default' ? users.filter((user) => user.namespace === 'default') : []),
                getUser: () => null,
            },
        } as unknown as Store
        const bot = new HappyBot({ syncEngine: {} as unknown as SyncEngine, botToken: '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11', publicUrl: 'https://example.com', store })
        const sent: Array<[number, string]> = []
        const api = bot.getBot().api as unknown as { sendMessage: (chatId: number, text: string) => Promise<unknown> }
        api.sendMessage = async (chatId, text) => {
            if (chatId === 101) throw new Error('Forbidden: bot was blocked by the user')
            sent.push([chatId, text])
        }
        const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
        try {
            await bot.sendHubAlert('25 call(s) through the entry failed or were refused in the last 10 minutes (holder-relay-disconnected 25)')
            // Each chat once, whatever how many users it is bound for; the one that could not be reached is not retried.
            // A chat bound in another namespace only (103) is not told: the relay's calls are the default namespace's.
            const message = '25 call(s) through the entry failed or were refused in the last 10 minutes (holder-relay-disconnected 25)'
            expect(sent).toEqual([[102, message]])
            expect(errorSpy).toHaveBeenCalledTimes(1)
            expect(String(errorSpy.mock.calls[0]?.[0])).toContain('101')
        } finally {
            errorSpy.mockRestore()
        }
    })

    it('with no chat bound to the bot it says nothing and asks nothing', async () => {
        const bot = new HappyBot({
            syncEngine: {} as unknown as SyncEngine,
            botToken: '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11',
            publicUrl: 'https://example.com',
            store: { users: { getUsersByPlatformAndNamespace: () => [], getUser: () => null } } as unknown as Store,
        })
        const api = bot.getBot().api as unknown as { sendMessage: (chatId: number, text: string) => Promise<unknown> }
        let asked = 0
        api.sendMessage = async () => { asked += 1 }
        await bot.sendHubAlert('no one to tell')
        expect(asked).toBe(0)
    })
})

