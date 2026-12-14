import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { en } from '@/lib/locales'
import { I18nProvider } from '@/lib/i18n-context'
import { ModelFallbackNotice } from './ModelFallbackNotice'

afterEach(cleanup)

function mount(metadata: unknown, gatewayNameOf?: (sourceId: string) => string | null) {
    return render(<I18nProvider><ModelFallbackNotice metadata={metadata} gatewayNameOf={gatewayNameOf} /></I18nProvider>)
}

const names: Record<string, string> = { src_aaaaaaaa: 'Home gateway', src_bbbbbbbb: 'Work gateway' }

/**
 * What the hub records when a dsh session whose model is on a gateway that is not mounted on the
 * machine any more is reopened while the machine holding that gateway's key is away: it is started
 * on the machine's own default model, and the record says so by leaving `to` empty.
 */
const BACK_TO_THE_MACHINE_DEFAULT = {
    from: '["berry-bbbbbbbb","b-second"]', fromSourceId: 'src_bbbbbbbb',
    to: '', toSourceId: 'src_aaaaaaaa',
    at: 1_700_000_000_000, reasonCode: 'machine-offline',
}

describe('ModelFallbackNotice', () => {
    it('says in words that the session runs on the machine\'s own default when the hub kept no model for it, with the gateway\'s name known', () => {
        mount({ modelFallback: BACK_TO_THE_MACHINE_DEFAULT }, (id) => names[id] ?? null)
        const notice = screen.getByTestId('model-fallback-notice')
        // The planned model is said as a model, and the reason in the page's words.
        expect(notice).toHaveTextContent('b-second')
        expect(notice).toHaveTextContent('That machine is offline')
        expect(notice).not.toHaveTextContent('berry-bbbbbbbb')
        // What it runs on is said in words, not left blank ("running on  on Home gateway" says nothing).
        expect(notice).toHaveTextContent(`This is running on ${en['modelCatalog.fallback.machineDefault']};`)
        expect(notice.textContent).not.toMatch(/running on\s+on\b/i)
        expect(notice.textContent).not.toMatch(/running on\s*;/i)
    })

    it('says the same when the page does not know the gateway\'s name', () => {
        mount({ modelFallback: BACK_TO_THE_MACHINE_DEFAULT })
        const notice = screen.getByTestId('model-fallback-notice')
        expect(notice).toHaveTextContent(`This is running on ${en['modelCatalog.fallback.machineDefault']};`)
        // Nor is the planned model given a gateway it does not know.
        expect(notice).toHaveTextContent('planned was b-second (')
        expect(notice.textContent).not.toMatch(/running on\s*;/i)
    })

    it('says a model the hub did record as that model, with its gateway', () => {
        mount({ modelFallback: { ...BACK_TO_THE_MACHINE_DEFAULT, to: 'glm-5.4' } }, (id) => names[id] ?? null)
        expect(screen.getByTestId('model-fallback-notice')).toHaveTextContent('This is running on glm-5.4 on Home gateway;')
    })

    it('says nothing for a session that has neither record, nor once the hub cleared them', () => {
        mount({ flavor: 'claude', path: '/repo' })
        expect(screen.queryByTestId('model-fallback-notice')).toBeNull()
        expect(screen.queryByTestId('model-plan-stale-notice')).toBeNull()
        cleanup()
        // A cleared record (the hub writes `null` once the owner picks a model).
        mount({ modelFallback: null, modelPlanStale: null })
        expect(screen.queryByTestId('model-fallback-notice')).toBeNull()
        expect(screen.queryByTestId('model-plan-stale-notice')).toBeNull()
    })

    it('closes each of the two notices apart, and says a later record again', () => {
        const metadata = {
            modelFallback: { from: 'opus', fromSourceId: 'src_aaaaaaaa', to: 'sonnet', toSourceId: 'src_aaaaaaaa', at: 1, reasonCode: 'no-key' },
            modelPlanStale: { reasonCode: 'gateway-changed', at: 5 },
        }
        const view = mount(metadata)
        expect(screen.getByTestId('model-fallback-notice')).toBeInTheDocument()
        expect(screen.getByTestId('model-plan-stale-notice')).toBeInTheDocument()

        fireEvent.click(within(screen.getByTestId('model-plan-stale-notice')).getByRole('button', { name: 'Dismiss' }))
        expect(screen.queryByTestId('model-plan-stale-notice')).toBeNull()
        expect(screen.getByTestId('model-fallback-notice')).toBeInTheDocument()

        // The hub writes a later stale record (another change under the session): said again.
        view.rerender(<I18nProvider><ModelFallbackNotice metadata={{ ...metadata, modelPlanStale: { reasonCode: 'push-failed', at: 9 } }} /></I18nProvider>)
        expect(screen.getByTestId('model-plan-stale-notice')).toHaveTextContent('its process refused the new setup')
        // The same record again (a sync event with the same metadata) stays closed.
        view.rerender(<I18nProvider><ModelFallbackNotice metadata={{ ...metadata, modelPlanStale: { reasonCode: 'gateway-changed', at: 5 } }} /></I18nProvider>)
        expect(screen.queryByTestId('model-plan-stale-notice')).toBeNull()
    })
})
