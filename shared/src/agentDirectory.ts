import { z } from 'zod'
import { AgentFlavorSchema, PERMISSION_MODES } from './modes'

/** Hints for presenting existing controls, never grants or client-supplied policy. */
export const AgentCapabilitiesSchema = z.object({
    modelChange: z.boolean(), effort: z.boolean(), reasoningEffort: z.boolean(),
    combinedEffort: z.boolean(), steer: z.boolean(),
    active: z.boolean().optional(), remote: z.boolean().optional(), activeSteer: z.boolean().optional(),
    label: z.string().optional(), permissionModes: z.array(z.enum(PERMISSION_MODES)).optional()
})
export type AgentCapabilities = z.infer<typeof AgentCapabilitiesSchema>
const profile = { contract: z.literal(1), flavor: AgentFlavorSchema, capabilities: AgentCapabilitiesSchema }
export const AgentProfileSchema = z.object({ ...profile, sessionId: z.string().min(1) })
export type AgentProfile = z.infer<typeof AgentProfileSchema>
export const AgentDirectorySectionSchema = z.enum(['models', 'efforts', 'variants'])
export type AgentDirectorySection = z.infer<typeof AgentDirectorySectionSchema>
export type AgentDirectoryScope = 'session' | 'machine'

/** Opaque ids are selection values, not display names. In particular, never parse
 * and rebuild a DSH JSON tuple or deduplicate Pi models across providers. */
export function directoryFields(flavor: string, section: AgentDirectorySection) {
    if (section === 'efforts') return ['options', 'value', 'name'] as const
    if (section === 'variants') return [null, 'modelId', 'name'] as const
    if (flavor === 'codex') return ['models', 'id', 'displayName'] as const
    if (flavor === 'claude') return ['availableModels', 'value', 'displayName'] as const
    return ['availableModels', 'modelId', 'name'] as const
}
const attributes = z.record(z.string(), z.unknown())
const item = z.object({ id: z.string().min(1), label: z.string().optional(), extra: attributes })
export const AgentDirectorySchema = z.object({
    ...profile, scope: z.enum(['session', 'machine']), id: z.string().min(1), section: AgentDirectorySectionSchema,
    success: z.boolean(), hasItems: z.boolean(), items: z.array(item), meta: attributes
}).refine(d => {
    const [list, value, name] = directoryFields(d.flavor, d.section)
    if ('success' in d.meta || (list && list in d.meta) || (!d.hasItems && d.items.length)) return false
    if (d.section === 'variants') return !d.hasItems && d.flavor === 'opencode' && d.scope === 'machine' &&
        (d.meta.variants === undefined || z.record(z.string(), z.array(z.string())).safeParse(d.meta.variants).success)
    if (d.section === 'efforts' && d.scope !== 'session') return false
    return d.items.every(row => !(value in row.extra || name in row.extra) &&
        (row.extra.available === undefined || typeof row.extra.available === 'boolean') &&
        (d.section !== 'models' || d.flavor !== 'pi' || typeof row.extra.provider === 'string'))
})
export type AgentDirectory = z.infer<typeof AgentDirectorySchema>

/** Bridge existing pickers without a second copy of the native response on the wire. */
export function restoreAgentDirectory(directory: AgentDirectory): Record<string, unknown> {
    const [list, value, name] = directoryFields(directory.flavor, directory.section)
    const restored: Record<string, unknown> = { ...directory.meta, success: directory.success }
    if (list && directory.hasItems) {
        restored[list] = directory.items.map(({ id, label, extra }) => ({
            ...extra, [value]: id, ...(label === undefined ? {} : { [name]: label })
        }))
    }
    return restored
}
