import { useState } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { ModeMenu } from './ModeMenu'
import type { PermissionMode } from '@berry/protocol'

function Harness(props: {
    onPermissionChange?: (mode: PermissionMode) => void
    permissionMode?: PermissionMode
    initialOpen?: boolean
}) {
    const [open, setOpen] = useState(props.initialOpen ?? false)
    return (
        <I18nProvider>
            <ModeMenu
                open={open}
                onOpenChange={setOpen}
                triggerRef={{ current: null }}
                controlsDisabled={false}
                agentFlavor="claude"
                showPermissionSettings
                permissionMode={props.permissionMode ?? 'default'}
                permissionModeOptions={[
                    { mode: 'default', label: 'Ask before changes' },
                    { mode: 'acceptEdits', label: 'Accept edits' },
                    { mode: 'yolo', label: 'Full access' },
                ]}
                permissionModes={['default', 'acceptEdits', 'yolo']}
                onPermissionChange={props.onPermissionChange ?? vi.fn()}
                showCollaborationSettings={false}
                collaborationMode={undefined}
                collaborationModeOptions={[]}
                onCollaborationChange={vi.fn()}
                showCopilotAgentModeSettings={false}
                copilotAgentMode={undefined}
                copilotAgentModeOptions={[]}
                onCopilotAgentModeChange={vi.fn()}
            />
        </I18nProvider>
    )
}

afterEach(() => {
    cleanup()
    localStorage.clear()
})

describe('ModeMenu', () => {
    it('shows the active permission in the trigger and lists the flavor options in a radiogroup', () => {
        const onPermissionChange = vi.fn()
        render(<Harness onPermissionChange={onPermissionChange} />)
        const trigger = screen.getByTestId('composer-mode-button')
        expect(trigger).toHaveAttribute('aria-label', 'Mode: Ask before changes')
        fireEvent.click(trigger)
        const popup = screen.getByTestId('composer-mode-popup')
        expect(popup).toBeInTheDocument()
        const group = within(popup).getByRole('radiogroup', { name: 'Permissions' })
        const radios = within(group).getAllByRole('radio')
        expect(radios.map((radio) => radio.getAttribute('data-testid'))).toEqual([
            'composer-mode-option-default',
            'composer-mode-option-acceptEdits',
            'composer-mode-option-yolo',
        ])
        expect(radios[0]).toHaveAttribute('aria-checked', 'true')
        expect(radios[0]).toHaveFocus()
        fireEvent.click(radios[1]!)
        expect(onPermissionChange).toHaveBeenCalledWith('acceptEdits')
        expect(screen.queryByTestId('composer-mode-popup')).toBeNull()
    })

    it('asks for confirmation before switching to a YOLO-style permission', () => {
        const onPermissionChange = vi.fn()
        render(<Harness onPermissionChange={onPermissionChange} />)
        fireEvent.click(screen.getByTestId('composer-mode-button'))
        fireEvent.click(screen.getByTestId('composer-mode-option-yolo'))
        expect(onPermissionChange).not.toHaveBeenCalled()
        expect(screen.queryByTestId('composer-mode-popup')).toBeNull()
        // The confirm dialog takes the click before the permission is applied.
        const confirm = screen.getByRole('button', { name: 'Switch to Full access' })
        fireEvent.click(confirm)
        expect(onPermissionChange).toHaveBeenCalledWith('yolo')
    })

    it('moves focus with the arrow keys and closes on Escape', () => {
        render(<Harness initialOpen />)
        const popup = screen.getByTestId('composer-mode-popup')
        const first = within(popup).getByTestId('composer-mode-option-default')
        expect(first).toHaveFocus()
        fireEvent.keyDown(first, { key: 'ArrowDown' })
        const second = within(popup).getByTestId('composer-mode-option-acceptEdits')
        expect(second).toHaveFocus()
        fireEvent.keyDown(second, { key: 'End' })
        expect(within(popup).getByTestId('composer-mode-option-yolo')).toHaveFocus()
        fireEvent.keyDown(window, { key: 'Escape' })
        expect(screen.queryByTestId('composer-mode-popup')).toBeNull()
    })
})