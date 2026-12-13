import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import type { SingleSessionRestart } from '@/hooks/useSessionRestart'
import { RestartSessionDialog } from './RestartSessionDialog'

function restartState(over: Partial<SingleSessionRestart> = {}): SingleSessionRestart {
    return {
        stage: 'confirm',
        outcome: null,
        error: null,
        busy: false,
        ask: vi.fn(),
        start: vi.fn(async () => {}),
        dismiss: vi.fn(),
        ...over
    }
}

function renderDialog(restart: SingleSessionRestart) {
    return render(
        <I18nProvider>
            <RestartSessionDialog
                restart={restart}
                sessionId="session-a"
                sessionName="Fix the flaky test"
                machineId="machine-a"
                machineName="Home"
            />
        </I18nProvider>
    )
}

describe('RestartSessionDialog', () => {
    it('asks about this one session by name', () => {
        const restart = restartState()
        renderDialog(restart)

        expect(screen.getByText('Restart this session?')).toBeInTheDocument()
        expect(screen.getByText(/The process of "Fix the flaky test" is ended/)).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Restart' }))
        expect(restart.start).toHaveBeenCalledOnce()
    })

    it('says what came of it in the same words the run’s rows use', () => {
        renderDialog(restartState({
            stage: 'settled',
            outcome: { ok: true, outcome: 'restarted', ms: 1457 }
        }))

        expect(screen.getByRole('status')).toHaveTextContent('Restarted')
    })

    it('says a gate that left the session alone as a reason, not as a failure', () => {
        renderDialog(restartState({
            stage: 'settled',
            outcome: {
                ok: true,
                outcome: 'skipped',
                code: 'permission_needed',
                reason: 'a process of the installed build has not come up on this machine yet',
                ms: 3
            }
        }))

        // The company machine has not been told yet that the hub may touch its files; nothing is broken.
        expect(screen.getByRole('status')).toHaveTextContent('Open a new dsh session on Home and allow "Documents" first')
        expect(screen.queryByRole('alert')).toBeNull()
    })

    it('says a refusal in the page’s words and keeps the question open', () => {
        renderDialog(restartState({
            error: new ApiError('HTTP 429', 429, 'restart_too_soon', '{"code":"restart_too_soon"}')
        }))

        expect(screen.getByRole('alert'))
            .toHaveTextContent('A session is restarted at most every 30 seconds; try again in a moment.')
    })

    it('disables the restart while a run of restarting sessions is under way', () => {
        renderDialog(restartState({ busy: true }))

        expect(screen.getByText(/A run of restarting sessions is under way/)).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Restart' })).toBeDisabled()
    })
})

describe('what the dialog must not promise', () => {
    it('asks before it takes a turn in flight, and carries that ask on the request', () => {
        // The confirm promised "a turn under way goes with it" and the request never carried `includeBusy`: the case an
        // operator most often wants — restart a session that is working — always answered `busy` and read as a failure of
        // another kind (2026-12-11 audit, C4).
        const restart = restartState()
        renderDialog(restart)

        const takeTurn = screen.getByRole('checkbox')
        expect(takeTurn).not.toBeChecked()

        fireEvent.click(screen.getByRole('button', { name: 'Restart' }))
        expect(restart.start).toHaveBeenLastCalledWith(false)

        fireEvent.click(takeTurn)
        expect(takeTurn).toBeChecked()
        fireEvent.click(screen.getByRole('button', { name: 'Restart' }))
        expect(restart.start).toHaveBeenLastCalledWith(true)
    })

    it('will not close while the hub is ending a process', () => {
        // A page that closed here stopped listening to an answer that still comes: neither the outcome nor the refreshed
        // session was shown, and the click read as "cancelled" a restart nobody had cancelled (2026-12-11 audit, C10).
        const restart = restartState({ stage: 'starting' })
        renderDialog(restart)

        fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' })
        expect(restart.dismiss).not.toHaveBeenCalled()
        expect(screen.getByRole('button', { name: 'Restarting…' })).toBeDisabled()
    })

    it('offers to close, not to cancel, once the hub has answered', () => {
        renderDialog(restartState({
            stage: 'settled',
            outcome: { ok: false, outcome: 'skipped', reason: 'derived_tool_work', ms: 3 }
        }))

        // Nothing is left to cancel: the secondary button closes (2026-12-11 audit, C12).
        expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
        expect(screen.getAllByRole('button', { name: 'Close' }).length).toBeGreaterThan(0)
    })
})
