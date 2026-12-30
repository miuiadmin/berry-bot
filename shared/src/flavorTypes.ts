export const PERMISSION_MODES = [
    'default',
    'acceptEdits',
    'auto',
    'bypassPermissions',
    'plan',
    'ask',
    'debug',
    'autoReview',
    'read-only',
    'safe-yolo',
    'yolo',
    'request-review',
    'always-proceed'
] as const
export type PermissionMode = typeof PERMISSION_MODES[number]

export type SteeringSessionMetadata = {
    flavor?: string | null
    cursorSessionId?: string | null
    cursorSessionProtocol?: 'acp' | 'stream-json' | null
    agyProtocol?: 'acp' | null
}

export type SteeringSessionState = {
    metadata?: SteeringSessionMetadata | null
    thinking?: boolean
    agentState?: { steeringActive?: boolean | null } | null
}

export type SteeringCapability = {
    activeTurnState: 'thinking' | 'steeringActive'
    supportsSession?: (metadata: SteeringSessionMetadata) => boolean
}

export type AgentConfigFieldId = 'model' | 'effort' | 'permission' | 'serviceTier' | 'collaborationMode'
export type AgentConfigFieldKind = 'select' | 'grouped-select' | 'dependent-select' | 'status'
export type AgentConfigOptionSource = 'static' | 'machine' | 'directory' | 'session' | 'model'

/** Model and effort field shape declared by a flavor and projected into a config descriptor. */
export type AgentConfigFieldShape = {
    readonly kind: Exclude<AgentConfigFieldKind, 'status'>
    readonly optionSource: AgentConfigOptionSource
}

/** Extra create-form settings field declared by a flavor. */
export type AgentConfigSettingField = AgentConfigFieldShape & {
    readonly id: Exclude<AgentConfigFieldId, 'model' | 'effort' | 'permission'>
}
