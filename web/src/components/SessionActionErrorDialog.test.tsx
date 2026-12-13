import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ApiTimeoutError } from '@/api/client'
import { en } from '@/lib/locales'
import { I18nProvider } from '@/lib/i18n-context'
import { clearSessionActionFailures, dismissSessionActionFailure, reportSessionActionFailure } from '@/lib/sessionActionFailures'
import { SessionActionErrorDialog } from './SessionActionErrorDialog'

afterEach(() => {
    cleanup()
    clearSessionActionFailures()
})

describe('SessionActionErrorDialog', () => {
    it('says in the page\'s words, and for how long it waited, of an archive the hub never answered', () => {
        reportSessionActionFailure({ kind: 'archive', sessionId: 'session-1', message: null, error: new ApiTimeoutError('POST', 120_000) })
        render(<I18nProvider><SessionActionErrorDialog /></I18nProvider>)

        expect(screen.getByText(en['dialog.archive.error'])).toBeInTheDocument()
        expect(screen.getByText(en['request.noAnswer']?.replace('{seconds}', '120') ?? '')).toBeInTheDocument()
        expect(screen.queryByText(/No answer from the hub/)).not.toBeInTheDocument()
    })

    it('keeps the hub\'s own sentence when it refused', () => {
        reportSessionActionFailure({ kind: 'archive', sessionId: 'session-1', message: 'Session did not acknowledge the archive within 30s; it may be unresponsive.' })
        render(<I18nProvider><SessionActionErrorDialog /></I18nProvider>)

        expect(screen.getByText('Session did not acknowledge the archive within 30s; it may be unresponsive.')).toBeInTheDocument()
        dismissSessionActionFailure()
    })
})
