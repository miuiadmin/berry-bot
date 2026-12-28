import { describe, expect, it } from 'vitest'
import { webDiagnosticPath, webDiagnosticRoute } from './webDiagnostics'

describe('web diagnostic paths', () => {
    it('folds ids and drops query/fragment so telemetry never carries session ids or tokens', () => {
        expect(webDiagnosticPath('/api/v1/sessions/d2b1cd9a-f810-44a8-a027-fc6d31a4b4ca/timeline?after=0%3A9&token=secret'))
            .toBe('/api/v1/sessions/:id/timeline')
        expect(webDiagnosticPath('/api/v1/sessions/sess_1234567890abcdef/timeline')).toBe('/api/v1/sessions/:id/timeline')
        expect(webDiagnosticPath('/api/v1/sessions/42/messages')).toBe('/api/v1/sessions/:id/messages')
        expect(webDiagnosticPath('/api/v1/sessions?limit=500')).toBe('/api/v1/sessions')
        expect(webDiagnosticRoute('/sessions/d2b1cd9a-f810-44a8-a027-fc6d31a4b4ca')).toBe('/sessions/:id')
    })
})
