import { describe, expect, it, vi } from 'vitest'
import { render, renderHook, screen } from '@testing-library/react'
import type { QueuedPromptWait } from '@berry/protocol'
import type { DecryptedMessage } from '@/types/api'
import { DeliveryNotice, useDeliveryNotice } from './DeliveryNotice'
import type { QueuedRowActions } from './queuedMessageActions'

// What the session's actions provider knows of the hub's account of the queue (the provider itself needs a session).
let promptWait: QueuedPromptWait | null | undefined
vi.mock('./queuedMessageActions', () => ({
    useOptionalQueuedMessageActions: () => ({ promptWait }),
}))

/** The key, and the numbers in it when there are any: what a sentence was asked for. */
vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({
        t: (key: string, params?: Record<string, string | number>) => (params ? `${key} ${JSON.stringify(params)}` : key)
    }),
}))

const MINUTE = 60_000

/**
 * Four answers, four sentences — and the row stops being an open question.
 *
 * Before this, every unsettled row said "delivery unverified, do not resend" and offered a check that re-read the same
 * state, so the sentence could only repeat. What the agent answered is what ends it: `held` is a normal queued prompt,
 * `absent` is a prompt the person may release, `unknown` is said plainly, and only an unasked row still offers the check.
 */
const row = (over: Partial<DecryptedMessage>) => ({
    id: 'm1',
    localId: 'lid-1',
    seq: 1,
    createdAt: Date.now() - 10 * MINUTE,
    content: { type: 'text', text: 'hi' },
    deliveryState: 'indeterminate',
    ...over,
} as unknown as DecryptedMessage)

/** A prompt the hub holds in a session's queue: nothing unsettled about it, simply not taken yet. */
const queued = (age: number, over: Partial<DecryptedMessage> = {}) => row({
    createdAt: Date.now() - age, deliveryState: undefined, status: 'queued', invokedAt: null, ...over
})

describe('delivery notice after a verification', () => {
    const noticeOf = (over: Partial<DecryptedMessage>) =>
        renderHook(() => useDeliveryNotice(row(over))).result.current

    it('names what the agent answered, and stops calling it unverified', () => {
        expect(noticeOf({ deliveryVerdict: 'held' })).toEqual({ key: 'queuedMessages.deliveryHeld' })
        expect(noticeOf({ deliveryVerdict: 'absent' })).toEqual({ key: 'queuedMessages.deliveryAbsent' })
        expect(noticeOf({ deliveryVerdict: 'unknown' })).toEqual({ key: 'queuedMessages.deliveryUnknown' })
    })

    it('keeps the old sentence for a row nobody has asked about', () => {
        expect(noticeOf({})).toEqual({ key: 'queuedMessages.verifyOutcome' })
    })

    it('says nothing about a delivered row', () => {
        expect(noticeOf({ invokedAt: Date.now(), deliveryVerdict: 'held' })).toBeNull()
    })

    it('uses the legacy-session notice when the session cannot answer verify-delivery', () => {
        const actions = { deliveryVerifyUnsupported: true } as unknown as QueuedRowActions
        expect(renderHook(() => useDeliveryNotice(row({ deliveryVerdict: 'unknown' }), actions)).result.current)
            .toEqual({ key: 'queuedMessages.deliveryUnsupported' })
        expect(renderHook(() => useDeliveryNotice(row({}), actions)).result.current)
            .toEqual({ key: 'queuedMessages.deliveryUnsupported' })
    })

    it('never appends pickupGuidance ("do not resend") or checkDelivery onto settled verdicts', () => {
        const actions = {
            fromTask: false,
            needsResolution: true,
            canCancel: true,
            cancel: vi.fn(),
            retryOutcome: vi.fn(),
            retryPending: false,
            checkDelivery: vi.fn(),
        } as unknown as QueuedRowActions

        const viewUnknown = render(<DeliveryNotice notice={{ key: 'queuedMessages.deliveryUnknown' }} actions={actions} />)
        expect(screen.getByRole('status').textContent).toBe('queuedMessages.deliveryUnknown')
        expect(screen.queryByRole('button', { name: 'queuedMessages.checkDelivery' })).toBeNull()
        expect(screen.getByRole('button', { name: 'queuedMessages.resend' })).toBeEnabled()
        expect(screen.getByRole('button', { name: 'queuedMessages.cancel' })).toBeEnabled()
        viewUnknown.unmount()

        const viewHeld = render(<DeliveryNotice notice={{ key: 'queuedMessages.deliveryHeld' }} actions={actions} />)
        expect(screen.getByRole('status').textContent).toBe('queuedMessages.deliveryHeld')
        expect(screen.queryByRole('button')).toBeNull()
        viewHeld.unmount()

        const taskActions = { ...actions, fromTask: true } as unknown as QueuedRowActions
        render(<DeliveryNotice notice={{ key: 'queuedMessages.deliveryUnsupported' }} actions={taskActions} />)
        expect(screen.getByRole('status').textContent).toBe('queuedMessages.deliveryUnsupported')
        expect(screen.queryByRole('button', { name: 'queuedMessages.resend' })).toBeNull()
        expect(screen.getByRole('button', { name: 'queuedMessages.skipTaskPrompt' })).toBeEnabled()
    })
})

/**
 * What a prompt waits for is the hub's to say.
 *
 * Until 0.2.79 the row guessed from its own age: a minute after it was sent, every waiting prompt read "the server has
 * the message, the agent has not confirmed receipt — if stuck, restart the session". On 2026-12-25 a scheduled prompt
 * read that for nineteen minutes behind a turn that was working the whole time. The hub knew, and now says.
 */
describe('a prompt the hub holds in a session\'s queue', () => {
    const wait = (over: Partial<QueuedPromptWait> = {}): QueuedPromptWait => ({
        reason: 'agent_turn',
        since: Date.now() - 30_000,
        turnStartedAt: Date.now() - 20 * MINUTE,
        lastProgressAt: Date.now() - 5_000,
        ...over
    })
    const noticeOf = (message: DecryptedMessage, actions?: QueuedRowActions) =>
        renderHook(() => useDeliveryNotice(message, actions)).result.current

    it('says at once what the hub says it waits for — not after a minute, and never "not confirmed"', () => {
        promptWait = wait()
        expect(noticeOf(queued(5_000))).toEqual({ key: 'queuedMessages.waitTurn' })
        render(<DeliveryNotice notice={{ key: 'queuedMessages.waitTurn' }} />)
        expect(screen.getByRole('status').textContent).toBe('queuedMessages.waitTurn')
        expect(screen.queryByText(/pickupGuidance/)).toBeNull()
    })

    it('the night of 2026-12-25: nineteen minutes behind a turn that was working the whole time', () => {
        promptWait = wait()
        // Before, by its age alone, this row said the agent had not confirmed receipt and pointed at a restart.
        expect(noticeOf(queued(19.5 * MINUTE))).toEqual({ key: 'queuedMessages.waitTurn' })
    })

    it('a turn gone quiet is said to be, with how long, and may be stopped', () => {
        promptWait = wait({ lastProgressAt: Date.now() - 4 * MINUTE })
        expect(noticeOf(queued(10_000))).toEqual({ key: 'queuedMessages.waitTurnSilent', params: { minutes: 4 } })
        // A turn of which the hub has no measure is not said to be quiet.
        promptWait = wait({ lastProgressAt: null })
        expect(noticeOf(queued(10_000))).toEqual({ key: 'queuedMessages.waitTurn' })
    })

    it('every reason has its own sentence', () => {
        promptWait = wait({ reason: 'awaiting_user' })
        expect(noticeOf(queued(10_000))).toEqual({ key: 'queuedMessages.waitUser' })
        promptWait = wait({ reason: 'agent_starting', since: Date.now() - 5 * MINUTE })
        expect(noticeOf(queued(10_000))).toEqual({ key: 'queuedMessages.waitStarting' })
        promptWait = wait({ reason: 'agent_offline', since: Date.now() - 5 * MINUTE })
        expect(noticeOf(queued(10_000))).toEqual({ key: 'queuedMessages.waitOffline' })
        promptWait = wait({ reason: 'dispatching' })
        expect(noticeOf(queued(10_000))).toEqual({ key: 'queuedMessages.waitDispatch' })
        promptWait = wait({ reason: 'dispatching', attempts: 1 })
        expect(noticeOf(queued(70_000))).toEqual({ key: 'queuedMessages.waitDispatchRetry', params: { attempts: 1 } })
        // A hand-over that has taken a minute, or that the hub has given up retrying, is the one wait that is stuck.
        promptWait = wait({ reason: 'dispatching', since: Date.now() - 2 * MINUTE })
        expect(noticeOf(queued(2 * MINUTE))).toEqual({ key: 'queuedMessages.waitStuck', params: { minutes: 2 } })
        promptWait = wait({ reason: 'dispatching', attempts: 3, since: Date.now() - 3 * MINUTE })
        expect(noticeOf(queued(3 * MINUTE))).toEqual({ key: 'queuedMessages.waitStuck', params: { minutes: 3 } })
        // Its own guidance is in its sentence; the old one is not added.
        render(<DeliveryNotice notice={{ key: 'queuedMessages.waitStuck', params: { minutes: 3 } }} />)
        expect(screen.getByRole('status').textContent).toBe('queuedMessages.waitStuck {"minutes":3}')
    })

    it('a verdict, a lost row and an old fault\'s leftover outrank it: they are answers about this very row', () => {
        promptWait = wait()
        expect(noticeOf(queued(5_000, { deliveryVerdict: 'held' }))).toEqual({ key: 'queuedMessages.deliveryHeld' })
        expect(noticeOf(queued(5_000, { deliveryVerdict: 'lost' }))).toEqual({ key: 'queuedMessages.deliveryLost' })
        expect(noticeOf(row({ deliveryVerdict: undefined }))).toEqual({ key: 'queuedMessages.verifyOutcome' })
        // A steer is not a queued prompt: it asks what became of it, as before.
        expect(noticeOf(queued(2 * MINUTE), { steerPending: true } as unknown as QueuedRowActions)).toEqual({ key: 'queuedMessages.verifyOutcome' })
    })

    it('on a hub that does not say, the row reads its age as it did', () => {
        promptWait = undefined
        expect(noticeOf(queued(5_000))).toBeNull()
        expect(noticeOf(queued(2 * MINUTE))).toEqual({ key: 'queuedMessages.awaitingPickup' })
        promptWait = null
        expect(noticeOf(queued(5_000))).toBeNull()
    })
})
