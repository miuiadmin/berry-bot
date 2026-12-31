import {
    AssistantRuntimeProvider,
    type ChatModelAdapter,
    useLocalRuntime,
} from '@assistant-ui/react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Ref } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { HappyComposer } from './HappyComposer'

vi.mock('@/components/AssistantChat/StatusBar', () => ({ StatusBar: () => null }))
vi.mock('@/hooks/useComposerDraft', () => ({
    useComposerDraft: () => ({ sessionId: undefined, complete: true, restoredAny: false, hasStoredAttachments: false }),
}))
vi.mock('@/hooks/usePlatform', () => ({
    usePlatform: () => ({
        isTelegram: false,
        isTouch: false,
        haptic: {
            impact: () => {},
            notification: () => {},
            selection: () => {},
        },
    }),
}))
vi.mock('@/hooks/usePWAInstall', () => ({
    usePWAInstall: () => ({
        installState: 'idle',
        canInstall: false,
        canInstallIOS: false,
        isStandalone: false,
        isIOS: false,
        promptInstall: async () => false,
        dismissInstall: () => {},
    }),
}))
vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({
        t: (key: string) => key === 'misc.typeAMessage' ? 'Type a message' : key,
    }),
}))

const adapter: ChatModelAdapter = {
    async *run() {},
}

function TestRuntime(props: { withSettings?: boolean }) {
    const runtime = useLocalRuntime(adapter)
    return (
        <AssistantRuntimeProvider runtime={runtime}>
            <HappyComposer
                agentFlavor={props.withSettings ? 'claude' : undefined}
                onPermissionModeChange={props.withSettings ? () => {} : undefined}
            />
            {props.withSettings ? (
                <button
                    type="button"
                    aria-label="Outside action"
                    onPointerDown={(event) => event.stopPropagation()}
                />
            ) : null}
        </AssistantRuntimeProvider>
    )
}

describe('HappyComposer plain-text expansion', () => {
    beforeEach(() => {
        localStorage.clear()
        localStorage.setItem('berry.composer.richMentions', '0')
    })

    it('preserves draft text and selection across expand and collapse', async () => {
        render(<TestRuntime />)

        const draft = 'A long draft with a selection in the middle that must survive both editor layout changes.'
        const collapsedInput = screen.getByRole('textbox') as HTMLTextAreaElement
        fireEvent.change(collapsedInput, { target: { value: draft } })
        collapsedInput.setSelectionRange(12, 36, 'forward')

        fireEvent.click(screen.getByTestId('composer-add-button'))
        fireEvent.click(screen.getByTestId('composer-add-expand'))

        await waitFor(() => {
            expect(screen.getByTestId('composer-shell')).toHaveAttribute('data-expanded', 'true')
            expect(screen.getByTestId('composer-collapse-button')).toBeInTheDocument()
            const expandedInput = screen.getByRole('textbox') as HTMLTextAreaElement
            expect(expandedInput).not.toBe(collapsedInput)
            expect(expandedInput.value).toBe(draft)
            expect(expandedInput.selectionStart).toBe(12)
            expect(expandedInput.selectionEnd).toBe(36)
            expect(expandedInput.selectionDirection).toBe('forward')
            expect(document.activeElement).toBe(expandedInput)
        })

        const expandedInput = screen.getByRole('textbox') as HTMLTextAreaElement
        expandedInput.setSelectionRange(42, 67, 'backward')
        fireEvent.click(screen.getByTestId('composer-collapse-button'))

        await waitFor(() => {
            expect(screen.getByTestId('composer-shell')).not.toHaveAttribute('data-expanded')
            const nextCollapsedInput = screen.getByRole('textbox') as HTMLTextAreaElement
            expect(nextCollapsedInput).not.toBe(expandedInput)
            expect(nextCollapsedInput.value).toBe(draft)
            expect(nextCollapsedInput.selectionStart).toBe(42)
            expect(nextCollapsedInput.selectionEnd).toBe(67)
            expect(nextCollapsedInput.selectionDirection).toBe('backward')
            expect(document.activeElement).toBe(nextCollapsedInput)
        })
    })

    it('closes the mode popup when clicking outside while preserving inside and trigger interactions', () => {
        render(<TestRuntime withSettings />)

        const modeButton = screen.getByTestId('composer-mode-button')
        fireEvent.click(modeButton)
        expect(screen.getByTestId('composer-mode-popup')).toBeInTheDocument()

        fireEvent.pointerDown(screen.getByTestId('composer-mode-popup').firstElementChild!)
        expect(screen.getByTestId('composer-mode-popup')).toBeInTheDocument()

        fireEvent.pointerDown(modeButton)
        expect(screen.getByTestId('composer-mode-popup')).toBeInTheDocument()

        fireEvent.click(modeButton)
        expect(screen.queryByTestId('composer-mode-popup')).not.toBeInTheDocument()

        fireEvent.click(modeButton)
        expect(screen.getByTestId('composer-mode-popup')).toBeInTheDocument()
        fireEvent.pointerDown(screen.getByRole('textbox'))
        expect(screen.queryByTestId('composer-mode-popup')).not.toBeInTheDocument()

        fireEvent.click(modeButton)
        expect(screen.getByTestId('composer-mode-popup')).toBeInTheDocument()
        fireEvent.pointerDown(screen.getByRole('button', { name: 'Outside action' }))
        expect(screen.queryByTestId('composer-mode-popup')).not.toBeInTheDocument()
    })
})
