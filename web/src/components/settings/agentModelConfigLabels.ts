import type { MachineModelConfigSyncState } from '@berry/protocol/agentModelConfig'

type Translate = (key: string, params?: Record<string, string | number>) => string

export function stateLabel(t: Translate, state: MachineModelConfigSyncState): string {
    return t(`settings.models.state.${state}`)
}

/** Names inside the changed-key lists that are not environment variables. */
const NAMED_KEYS: Record<string, string> = {
    'llm-deepseek.baseURL': 'settings.models.key.dshBaseUrl',
    'llm-deepseek.models': 'settings.models.key.dshModels',
    'acp.model': 'settings.models.key.dshDefaultModel',
    'agent-default-model.model': 'settings.models.key.dshDefaultModel',
    overlay: 'settings.models.key.dshOverlay',
    launch: 'settings.models.key.dshLaunch',
}

/** A changed key in words. An environment variable's name is its own label. */
export function keyLabel(t: Translate, key: string): string {
    const named = NAMED_KEYS[key]
    return named ? t(named) : key
}

/** A changed-key list in words; two keys with one meaning are said once. */
export function keyList(t: Translate, keys: string[] | undefined): string {
    const labels: string[] = []
    for (const key of keys ?? []) {
        const label = keyLabel(t, key)
        if (!labels.includes(label)) labels.push(label)
    }
    return labels.join(', ')
}
