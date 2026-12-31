import { describe, expect, it, vi } from 'vitest'
import { buildSessionModeMenu, getSessionModeIcon, getSessionModeTone } from './sessionModeMenu'

const translate = (key: string) => key

function baseInput(overrides: Record<string, unknown> = {}) {
    return {
        agentFlavor: 'claude',
        permissionMode: 'default',
        permissionModeOptions: [
            { mode: 'default', label: 'Ask before changes' },
            { mode: 'acceptEdits', label: 'Auto-accept edits' },
            { mode: 'plan', label: 'Plan mode' },
        ],
        permissionModes: ['default', 'acceptEdits', 'plan'],
        showPermissionSettings: true,
        onPermissionChange: vi.fn(),
        collaborationModeOptions: [],
        showCollaborationSettings: false,
        onCollaborationChange: vi.fn(),
        copilotAgentModeOptions: [],
        showCopilotAgentModeSettings: false,
        onCopilotAgentModeChange: vi.fn(),
        controlsDisabled: false,
        translate,
        ...overrides,
    } as Parameters<typeof buildSessionModeMenu>[0]
}

describe('buildSessionModeMenu', () => {
    it('builds a single permission group for Claude and keeps plan once', () => {
        const model = buildSessionModeMenu(baseInput())
        expect(model.groups.map((group) => group.id)).toEqual(['permission'])
        expect(model.items.map((item) => item.mode)).toEqual(['default', 'acceptEdits', 'plan'])
        expect(model.trigger).toMatchObject({ mode: 'default', tone: 'blue' })
    })

    it('adds the Codex plan checkbox ahead of the permission radio group', () => {
        const onCollaborationChange = vi.fn()
        const model = buildSessionModeMenu(baseInput({
            agentFlavor: 'codex',
            permissionMode: 'default',
            permissionModeOptions: [{ mode: 'default', label: 'Ask' }, { mode: 'yolo', label: 'YOLO' }],
            showCollaborationSettings: true,
            collaborationModeOptions: [{ mode: 'default', label: 'Default' }, { mode: 'plan', label: 'Plan' }],
            collaborationMode: 'plan',
            onCollaborationChange,
        }))
        expect(model.groups.map((group) => group.id)).toEqual(['plan', 'permission'])
        expect(model.groups[0]?.items[0]).toMatchObject({ kind: 'checkbox', checked: true, mode: 'plan' })
        expect(model.trigger).toMatchObject({ mode: 'plan', icon: 'notepad' })
        model.groups[0]?.items[0]?.apply()
        expect(onCollaborationChange).toHaveBeenCalledWith('default')
    })

    it('lets a YOLO permission own the trigger icon and tone even on Codex', () => {
        const model = buildSessionModeMenu(baseInput({
            agentFlavor: 'codex',
            permissionMode: 'yolo',
            permissionModeOptions: [{ mode: 'default', label: 'Ask' }, { mode: 'yolo', label: 'YOLO' }],
            showCollaborationSettings: true,
            collaborationModeOptions: [{ mode: 'default', label: 'Default' }, { mode: 'plan', label: 'Plan' }],
            collaborationMode: 'plan',
        }))
        expect(model.trigger).toMatchObject({ mode: 'yolo', tone: 'warning', icon: 'shield-alert' })
        expect(model.items.find((item) => item.mode === 'yolo')).toMatchObject({ confirm: false, tone: 'warning', checked: true })
        expect(model.items.find((item) => item.mode === 'default')).toMatchObject({ confirm: false })
    })

    it('adds the Copilot agent-mode group after permissions', () => {
        const onCopilotAgentModeChange = vi.fn()
        const model = buildSessionModeMenu(baseInput({
            agentFlavor: 'copilot',
            copilotAgentMode: 'autopilot',
            showCopilotAgentModeSettings: true,
            copilotAgentModeOptions: [
                { mode: 'interactive', label: 'Interactive' },
                { mode: 'plan', label: 'Plan' },
                { mode: 'autopilot', label: 'Autopilot' },
            ],
            onCopilotAgentModeChange,
        }))
        expect(model.groups.map((group) => group.id)).toEqual(['permission', 'copilot'])
        expect(model.trigger).toMatchObject({ mode: 'autopilot' })
        model.groups[1]?.items[0]?.apply()
        expect(onCopilotAgentModeChange).toHaveBeenCalledWith('interactive')
    })

    it('maps mode icons and guarded blue tone', () => {
        expect(getSessionModeIcon('plan')).toBe('notepad')
        expect(getSessionModeIcon('acceptEdits')).toBe('shield-check')
        expect(getSessionModeTone('default')).toBe('blue')
        expect(getSessionModeTone('acceptEdits')).toBe('subtle')
        expect(getSessionModeTone('bypassPermissions')).toBe('warning')
    })
})
