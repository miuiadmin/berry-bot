import {
    AGENT_FLAVORS,
    getEffortConfigField,
    getModelConfigField,
    getSettingsConfigFields,
    usesNativePermissionSelect,
    usesYoloToggleCreateForm,
    type AgentFlavor,
} from './flavors'

export type AgentConfigFieldId = 'model' | 'effort' | 'permission' | 'serviceTier' | 'collaborationMode'
export type AgentConfigSection = 'model' | 'effort' | 'permission' | 'settings'
export type AgentConfigFieldKind = 'select' | 'grouped-select' | 'dependent-select' | 'status'
export type AgentConfigOptionSource = 'static' | 'machine' | 'directory' | 'session' | 'model'
export type AgentConfigAvailability = 'create' | 'session' | 'both' | 'managed'

export type AgentConfigFieldDescriptor = {
    id: AgentConfigFieldId
    section: AgentConfigSection
    kind: AgentConfigFieldKind
    optionSource?: AgentConfigOptionSource
    availability: AgentConfigAvailability
    unavailableReason?: string
}

export type AgentConfigDescriptor = {
    flavor: string
    fields: AgentConfigFieldDescriptor[]
}

const PERMISSION: AgentConfigFieldDescriptor = {
    id: 'permission', section: 'permission', kind: 'select', optionSource: 'static', availability: 'both'
}
const MANAGED_PERMISSION: AgentConfigFieldDescriptor = {
    id: 'permission',
    section: 'permission',
    kind: 'status',
    availability: 'managed',
    unavailableReason: 'Managed by agent'
}

function fields(...items: AgentConfigFieldDescriptor[]): AgentConfigFieldDescriptor[] {
    return items
}

function descriptorFields(flavor: AgentFlavor): AgentConfigFieldDescriptor[] {
    const built: AgentConfigFieldDescriptor[] = []
    const model = getModelConfigField(flavor)
    if (model) {
        built.push({ id: 'model', section: 'model', ...model, availability: 'both' })
    }
    const effort = getEffortConfigField(flavor)
    if (effort) {
        built.push({ id: 'effort', section: 'effort', ...effort, availability: 'both' })
    }
    built.push(usesNativePermissionSelect(flavor) || usesYoloToggleCreateForm(flavor) ? PERMISSION : MANAGED_PERMISSION)
    for (const { id, kind, optionSource } of getSettingsConfigFields(flavor)) {
        built.push({ id, section: 'settings', kind, optionSource, availability: 'both' })
    }
    return fields(...built)
}

const BUILTIN_DESCRIPTORS = Object.fromEntries(
    AGENT_FLAVORS.map((flavor) => [flavor, descriptorFields(flavor)])
) as Record<AgentFlavor, AgentConfigFieldDescriptor[]>

export function getAgentConfigDescriptor(flavor: AgentFlavor): AgentConfigDescriptor {
    return { flavor, fields: BUILTIN_DESCRIPTORS[flavor] }
}

export function getBuiltinAgentConfigDescriptors(): AgentConfigDescriptor[] {
    return AGENT_FLAVORS.map(getAgentConfigDescriptor)
}
