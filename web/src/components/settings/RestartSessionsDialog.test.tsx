import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { ApiError } from '@/api/client'
import type { SessionRestartAll } from '@/hooks/useSessionRestartAll'
import { RestartSessionsDialog, restartResultWords } from './RestartSessionsDialog'
import { en } from '@/lib/locales'

function restartState(over: Partial<SessionRestartAll>): SessionRestartAll {
    return {
        stage: 'idle',
        run: null,
        error: null,
        failed: [],
        watching: false,
        preview: null,
        previewing: false,
        staleMeters: [],
        clearingMeter: null,
        meterClear: null,
        clearStaleMeter: vi.fn(async () => {}),
        previewPlan: vi.fn(async () => {}),
        ask: vi.fn(),
        start: vi.fn(async () => {}),
        retryFailed: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
        resumeWatching: vi.fn(),
        dismiss: vi.fn(),
        ...over
    }
}

const machineNames: Record<string, string> = { 'machine-a': 'Home' }

function renderDialog(restart: SessionRestartAll, onlineCount = 3) {
    return render(
        <I18nProvider>
            <RestartSessionsDialog
                restart={restart}
                onlineCount={onlineCount}
                machineName={(machineId) => machineNames[machineId]}
                sessionName={(sessionId) => `Session ${sessionId}`}
            />
        </I18nProvider>
    )
}

describe('RestartSessionsDialog', () => {
    it('says what the hub\'s plan would restart, not how many sessions are online', () => {
        // 82 online, 11 the plan would actually touch: the confirm used to promise all 82 (2026-12-11 audit, R-14/C5).
        const restart = restartState({
            stage: 'confirm',
            preview: { total: 82, queued: 11, skipped: 71, byReason: { permission_needed: 20, busy_turn: 7, not_running: 44, not_dsh: 1 } }
        })
        renderDialog(restart, 82)

        expect(screen.getByText(/This restarts 11 of the 82 online sessions; the other 71 are left alone/)).toBeInTheDocument()
        // And why the rest are left alone, so the gap does not read as a bug: the two biggest reasons, and no more.
        const reasons = screen.getByText(/Left alone:/)
        expect(reasons.textContent).toContain('44')
        expect(reasons.textContent).toContain(en['settings.machines.restartAll.skip.not_running'])
        // Three at most, biggest first: a run of ninety sessions would otherwise print a paragraph of gates.
        expect(reasons.textContent).not.toContain(en['settings.machines.restartAll.skip.not_dsh'])
        // The gate that needs a person says what to do about it, and does not name a session's machine here.
        expect(reasons.textContent).toContain(en['settings.machines.restartAll.skip.permission_needed'].split('{machine}')[0].trim())
    })

    it('says that a session it restarts keeps a background-job meter that still says running', () => {
        // A `running` row whose supervisor stopped reporting does not hold a restart back (v29.245) — but a restart does
        // not clear it either. A confirm that said nothing left the operator to find the chip still there afterwards,
        // with no way to tell that from a restart that did not come off (2026-12-11 audit, I-4).
        const restart = restartState({
            stage: 'confirm',
            preview: { total: 82, queued: 12, skipped: 70, byReason: { not_running: 39 }, staleJobs: 1 }
        })
        renderDialog(restart, 82)

        const line = screen.getByTestId('restart-stale-jobs')
        expect(line.textContent).toContain('1')
        expect(line.textContent).toContain(en['settings.machines.restartAll.plan.staleJobs'].split('{count}')[1]!.trim().slice(0, 20))
    })

    it('says nothing about stale meters when there are none', () => {
        const restart = restartState({
            stage: 'confirm',
            preview: { total: 4, queued: 2, skipped: 2, byReason: { not_running: 2 }, staleJobs: 0 }
        })
        renderDialog(restart, 4)

        expect(screen.queryByTestId('restart-stale-jobs')).toBeNull()
    })

    it('offers to clear each stale meter the plan named, with the record the hub has to be shown', () => {
        // The count alone left the operator with a sentence and no way to act on it: the meter outlived the restart and
        // the confirm had no entry that removed it (2026-12-11 audit, I-4).
        const meter = { sessionId: 'session-a', jobKey: 'import', runId: 'gen-1', startedAt: 10, heartbeatAt: 20 }
        const clearStaleMeter = vi.fn(async () => {})
        const restart = restartState({
            stage: 'confirm',
            preview: { total: 4, queued: 2, skipped: 2, byReason: { not_running: 2 }, staleJobs: 1, staleMeters: [meter] },
            staleMeters: [meter],
            clearStaleMeter
        })
        renderDialog(restart, 4)

        // The name is in the button, not only next to it: a column of identical "Clear the record" buttons says nothing
        // to a reader about which session it is on.
        fireEvent.click(screen.getByRole('button', { name: 'Clear the background-job record of Session session-a' }))

        // The whole record, not the session id: `clear-stale` compares key, generation, start and heartbeat.
        expect(clearStaleMeter).toHaveBeenCalledWith(meter)
    })

    it('clears one meter at a time and says which one is being cleared', () => {
        const first = { sessionId: 'session-a', jobKey: 'import', runId: 'gen-1', startedAt: 10, heartbeatAt: 20 }
        const second = { sessionId: 'session-b', jobKey: 'export', runId: 'gen-2', startedAt: 11, heartbeatAt: 21 }
        const restart = restartState({
            stage: 'confirm',
            preview: { total: 4, queued: 2, skipped: 2, byReason: { not_running: 2 }, staleJobs: 2, staleMeters: [first, second] },
            staleMeters: [first, second],
            clearingMeter: 'session-a'
        })
        renderDialog(restart, 4)

        const buttons = screen.getAllByTestId('restart-clear-stale')
        expect(buttons[0]).toHaveTextContent('Clearing…')
        // Two in flight would both re-read the plan, and the second read would answer the first click.
        expect(buttons[1]).toBeDisabled()
    })

    it.each([
        ['cleared', 'settings.machines.restartAll.staleJobs.cleared'],
        ['changed', 'settings.machines.restartAll.staleJobs.changed'],
        ['failed', 'settings.machines.restartAll.staleJobs.failed'],
    ] as const)('says what came of the clear: %s', (outcome, key) => {
        const restart = restartState({
            stage: 'confirm',
            meterClear: { sessionId: 'session-a', outcome }
        })
        renderDialog(restart, 4)

        const line = screen.getByTestId('restart-stale-result')
        expect(line.textContent).toBe(en[key].replace('{name}', 'Session session-a'))
        // Polite: the answer to a click the reader made, not an interruption.
        expect(line).toHaveAttribute('role', 'status')
    })

    it('flags a clear that did not come off, and leaves a refusal as information', () => {
        const failed = restartState({ stage: 'confirm', meterClear: { sessionId: 'session-a', outcome: 'failed' } })
        const { unmount } = renderDialog(failed, 4)
        expect(screen.getByTestId('restart-stale-result').className).toContain('text-red-600')
        unmount()

        // `changed` is the hub saying what it holds now — not an error of the click.
        const changed = restartState({ stage: 'confirm', meterClear: { sessionId: 'session-a', outcome: 'changed' } })
        renderDialog(changed, 4)
        expect(screen.getByTestId('restart-stale-result').className).toContain('text-[var(--app-hint)]')
    })

    it('asks the hub for a fresh plan when the box that changes it is ticked', () => {
        const previewPlan = vi.fn(async () => {})
        const restart = restartState({ stage: 'confirm', previewPlan })
        renderDialog(restart, 4)

        fireEvent.click(screen.getByRole('checkbox'))
        expect(previewPlan).toHaveBeenCalledWith(true)
    })

    it('says a refusal in the page\'s language, under the confirm that asked', async () => {
        // The confirm owns the sentence; it was the hub's English one (`… only available to the hub owner`) under a
        // Chinese dialog, while the words for the code sat unreachable (2026-12-11 audit, C6).
        const start = vi.fn(async () => {
            throw new ApiError('HTTP 403: nope', 403, 'namespace_forbidden', JSON.stringify({ error: 'nope', code: 'namespace_forbidden' }))
        })
        const restart = restartState({ stage: 'confirm', start })
        renderDialog(restart, 4)

        fireEvent.click(screen.getByRole('button', { name: 'Restart' }))

        expect(await screen.findByText(en['settings.machines.restartAll.error.namespaceForbidden'])).toBeInTheDocument()
    })

    it('says how many sessions the confirm takes, and that a turn in flight goes with them', () => {
        const restart = restartState({ stage: 'confirm' })
        renderDialog(restart, 4)

        expect(screen.getByText('Restart all sessions?')).toBeInTheDocument()
        expect(screen.getByText(/4 online sessions will be disconnected and opened again/)).toBeInTheDocument()
        // A turn in flight is the operator's to take, not the button's: off unless ticked.
        expect(screen.getByText(/a turn in flight is left alone/i)).toBeInTheDocument()
        const takeTurns = screen.getByRole('checkbox')
        expect(takeTurns).not.toBeChecked()

        fireEvent.click(screen.getByRole('button', { name: 'Restart' }))
        expect(restart.start).toHaveBeenCalledWith({ includeBusy: false })

        fireEvent.click(takeTurns)
        fireEvent.click(screen.getByRole('button', { name: 'Restart' }))
        expect(restart.start).toHaveBeenLastCalledWith({ includeBusy: true })
    })

    it('will not close while the ask is on its way', () => {
        const restart = restartState({ stage: 'starting' })
        renderDialog(restart, 4)

        // Both buttons are disabled and the label says why.
        expect(screen.getByRole('button', { name: 'Starting…' })).toBeDisabled()
        expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()

        // Esc and the backdrop are the only other ways out, and closing here left a run going with nothing showing it
        // — the click then read as "cancelled" a restart nobody had cancelled (2026-12-11 audit).
        fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' })
        expect(restart.dismiss).not.toHaveBeenCalled()
    })

    it('says one online session in the singular', () => {
        renderDialog(restartState({ stage: 'confirm' }), 1)

        expect(screen.getByText(/1 online session will be disconnected and opened again/)).toBeInTheDocument()
    })

    it('forgets the "also restart the ones with a turn in flight" box when it is closed', () => {
        const restart = restartState({ stage: 'confirm' })
        const { rerender } = renderDialog(restart)

        fireEvent.click(screen.getByRole('checkbox'))
        expect(screen.getByRole('checkbox')).toBeChecked()

        // Closed and opened again for another ask.
        rerender(
            <I18nProvider>
                <RestartSessionsDialog restart={restartState({ stage: 'idle' })} onlineCount={3} />
            </I18nProvider>
        )
        rerender(
            <I18nProvider>
                <RestartSessionsDialog
                    restart={restartState({ stage: 'confirm' })}
                    onlineCount={3}
                />
            </I18nProvider>
        )

        // A destructive default that is remembered is one click away from interrupting every turn on the hub.
        expect(screen.getByRole('checkbox')).not.toBeChecked()
    })

    it('shows the run as it goes: how far, on which session, and what became of each', () => {
        const restart = restartState({
            stage: 'running',
            watching: true,
            run: {
                runId: 'restart-1',
                state: 'running',
                total: 3,
                done: 1,
                startedAt: 1,
                results: [
                    { sessionId: 'session-a', machineId: 'machine-a', flavor: 'dsh', status: 'restarted' },
                    { sessionId: 'session-b', machineId: 'machine-a', flavor: 'dsh', status: 'ending' },
                    { sessionId: 'session-c', machineId: 'machine-a', flavor: 'dsh', status: 'queued' }
                ]
            }
        })
        renderDialog(restart)

        // One live region, and it says a whole sentence rather than the count on its own: the count changes every
        // second and is not worth announcing.
        expect(screen.getAllByRole('status')).toHaveLength(1)
        expect(screen.getByRole('status')).toHaveTextContent('1/3 · Current: Session session-b')
        // The visible copy is not read twice: it is the same sentence, hidden from the reader.
        expect(screen.getAllByText('1/3 · Current: Session session-b')).toHaveLength(2)
        expect(screen.getByText('Session session-a')).toBeInTheDocument()
        expect(screen.getAllByTestId('restart-session-row')).toHaveLength(3)
        expect(screen.getByText('Ending')).toBeInTheDocument()
    })

    it('names the session of each row to a screen reader', () => {
        renderDialog(restartState({
            stage: 'running',
            watching: true,
            run: {
                runId: 'restart-1',
                state: 'running',
                total: 2,
                done: 0,
                startedAt: 1,
                results: [
                    { sessionId: 'session-a', machineId: 'machine-a', flavor: 'dsh', status: 'queued' },
                    { sessionId: 'session-b', machineId: 'machine-a', flavor: 'dsh', status: 'queued' }
                ]
            }
        }))

        const rows = screen.getAllByTestId('restart-session-row')
        // Two rows with the same status word: without the name, a reader lists "Queued, Queued".
        expect(rows[0]).toHaveAttribute('aria-label', 'Session session-a · Queued')
        expect(rows[1]).toHaveAttribute('aria-label', 'Session session-b · Queued')
        expect(screen.getByRole('list')).toBeInTheDocument()
    })

    it('says a session that needs the machine to allow Documents is left alone, not failed', () => {
        const restart = restartState({
            stage: 'done',
            run: {
                runId: 'restart-1',
                state: 'done',
                total: 1,
                done: 1,
                startedAt: 1,
                // The plan names the gate as the reason of a session it leaves alone before the run starts.
                results: [{
                    sessionId: 'session-a',
                    machineId: 'machine-a',
                    flavor: 'dsh',
                    status: 'skipped',
                    reason: 'permission_needed'
                }]
            }
        })
        renderDialog(restart)

        expect(screen.getByText(/Open a new dsh session on Home and allow "Documents" first/)).toBeInTheDocument()
        expect(screen.getByText('Left alone')).toBeInTheDocument()
        expect(screen.queryByText('Failed')).toBeNull()
        // Nothing failed, so there is nothing to ask again for.
        expect(screen.queryByRole('button', { name: /Retry the/ })).toBeNull()
    })

    it('shows a run that ran out of time as one, not as one that finished', () => {
        renderDialog(restartState({
            stage: 'timed_out',
            run: { runId: 'restart-1', state: 'timed_out', total: 2, done: 2, startedAt: 1, results: [] }
        }))

        expect(screen.getByRole('status')).toHaveTextContent(/The run ran out of time/)
        // ...and it is not also read as part of the description.
        expect(screen.getAllByText(/The run ran out of time/)).toHaveLength(2)
    })

    it('offers a retry that names the sessions that failed', () => {
        const restart = restartState({
            stage: 'done',
            failed: [
                { sessionId: 'session-a', machineId: 'machine-a', flavor: 'dsh', status: 'failed', code: 'session_not_resumed' },
                { sessionId: 'session-c', machineId: 'machine-a', flavor: 'dsh', status: 'failed', code: 'process_not_ended' }
            ],
            run: {
                runId: 'restart-1',
                state: 'done',
                total: 2,
                done: 2,
                startedAt: 1,
                // Long finished: the hub's 30 s window for these sessions is long past.
                finishedAt: 1,
                results: [
                    { sessionId: 'session-a', machineId: 'machine-a', flavor: 'dsh', status: 'failed', code: 'session_not_resumed' },
                    { sessionId: 'session-c', machineId: 'machine-a', flavor: 'dsh', status: 'failed', code: 'process_not_ended' }
                ]
            }
        })
        renderDialog(restart)

        // The failure is said in the page's words, not in the hub's English prose with an id and a millisecond count.
        expect(screen.getByText('The session did not come back in a process of the installed build')).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Retry the 2 that failed' }))
        expect(restart.retryFailed).toHaveBeenCalledOnce()
    })

    it('will not offer a retry inside the hub’s 30 s window, and says how long is left', () => {
        const restart = restartState({
            stage: 'done',
            failed: [{ sessionId: 'session-a', machineId: 'machine-a', flavor: 'dsh', status: 'failed', code: 'restart_failed' }],
            run: {
                runId: 'restart-1',
                state: 'done',
                total: 1,
                done: 1,
                startedAt: 1,
                finishedAt: Date.now(),
                results: [{ sessionId: 'session-a', machineId: 'machine-a', flavor: 'dsh', status: 'failed', code: 'restart_failed' }]
            }
        })
        renderDialog(restart)

        // Pressing it here is refused for every row (`restart_too_soon`): the button says how long, rather than failing.
        const retry = screen.getByRole('button', { name: /Again in \d+s/ })
        expect(retry).toBeDisabled()
        expect(restart.retryFailed).not.toHaveBeenCalled()
    })

    it('cancels the run that is still going', () => {
        const restart = restartState({
            stage: 'running',
            watching: true,
            run: {
                runId: 'restart-1',
                state: 'running',
                total: 2,
                done: 0,
                startedAt: 1,
                results: [{ sessionId: 'session-a', machineId: 'machine-a', flavor: 'dsh', status: 'ending' }]
            }
        })
        renderDialog(restart)

        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
        expect(restart.cancel).toHaveBeenCalledOnce()
    })

    it('keeps a way out when the run can no longer be read', () => {
        // The page gave up asking: the run is still the hub's, so the stage stays `running` — but the footer offers
        // "ask again" and "close" instead of only "cancel" (2026-12-11 audit: that was a page with no way out).
        const restart = restartState({
            stage: 'running',
            watching: false,
            error: new ApiError('HTTP 500', 500, 'server_error', ''),
            run: {
                runId: 'restart-1',
                state: 'running',
                total: 2,
                done: 0,
                startedAt: 1,
                results: [{ sessionId: 'session-a', machineId: 'machine-a', flavor: 'dsh', status: 'ending' }]
            }
        })
        renderDialog(restart)

        expect(screen.getByRole('alert')).toHaveTextContent('Could not restart the sessions.')
        fireEvent.click(screen.getByRole('button', { name: 'Keep watching' }))
        expect(restart.resumeWatching).toHaveBeenCalledOnce()
        fireEvent.click(screen.getByRole('button', { name: 'Close' }))
        expect(restart.dismiss).toHaveBeenCalledOnce()
    })

    it('says a refused cancel in the page’s words', () => {
        renderDialog(restartState({
            stage: 'running',
            run: { runId: 'restart-1', state: 'running', total: 1, done: 0, startedAt: 1, results: [] },
            // 503 `restart_disabled`: the run is still going, and the page must not claim it stopped.
            error: new ApiError('HTTP 503', 503, 'restart_disabled', '{"code":"restart_disabled"}')
        }))

        expect(screen.getByRole('alert')).toHaveTextContent('Restarting sessions is switched off on this hub (BERRY_SESSION_RESTART=off).')
    })

    it('makes the list of sessions a keyboard-reachable, named region', () => {
        renderDialog(restartState({
            stage: 'running',
            watching: true,
            run: { runId: 'restart-1', state: 'running', total: 1, done: 0, startedAt: 1, results: [] }
        }))

        const region = screen.getByRole('region', { name: 'Sessions of this run' })
        expect(region).toHaveAttribute('tabindex', '0')
        expect(region.className).toContain('overscroll-contain')
    })
})

describe('restartResultWords', () => {
    const t = (key: string, params?: Record<string, string | number>) => {
        const template = (en as Record<string, string>)[key]
        if (template === undefined) throw new Error(`missing key ${key}`)
        return template.replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? `{${name}}`))
    }

    it('keeps the hub’s own words for a skip this page has no wording for', () => {
        expect(restartResultWords(t, {
            sessionId: 'session-a',
            machineId: 'machine-a',
            flavor: 'dsh',
            status: 'skipped',
            code: 'some_new_gate',
            reason: 'the hub made something up'
        }, () => 'Home')).toBe('the hub made something up')
    })

    it('says the gate the plan named as a reason, in the page’s words', () => {
        expect(restartResultWords(t, {
            sessionId: 'session-a',
            machineId: 'machine-a',
            flavor: 'dsh',
            status: 'skipped',
            reason: 'permission_needed'
        }, () => 'Home')).toBe('Open a new dsh session on Home and allow "Documents" first')
    })

    it('says the codes only the single-session path produces', () => {
        for (const code of ['busy', 'no_machine', 'session_not_found', 'run_cancelled', 'run_timed_out']) {
            expect(restartResultWords(t, {
                sessionId: 'session-a',
                machineId: 'machine-a',
                flavor: 'dsh',
                status: 'skipped',
                code
            }, () => 'Home')).not.toBe(code)
        }
    })
})
