import { showsDefaultEffortLabel, supportsEffort, usesSessionModelReasoningEffort } from '@berry/protocol'

/** Labels shared by SessionHeader and composer StatusBar for supported reasoning providers. */

export function formatCompactReasoningLabel(effort?: string | null): string {
    const normalized = effort?.trim().toLowerCase()
    if (!normalized || normalized === 'default') return 'default'
    return normalized
}

export function formatReasoningLabel(effort?: string | null, showLabel = true): string {
    const value = formatCompactReasoningLabel(effort)
    return showLabel ? `effort ${value}` : value
}

/**
 * Status metadata comes from different session fields by agent protocol:
 * Codex/OpenCode/DSH publish model reasoning effort; the other effort-capable
 * flavors publish effort.
 */
export function getReasoningEffortForFlavor(
    agentFlavor: string | null | undefined,
    modelReasoningEffort?: string | null,
    effort?: string | null
): string | null {
    if (usesSessionModelReasoningEffort(agentFlavor)) {
        return modelReasoningEffort?.trim() || null
    }
    if (supportsEffort(agentFlavor)) {
        return effort?.trim() || null
    }
    return null
}

export function shouldShowReasoningStatusLabel(
    agentFlavor: string | null | undefined,
    reasoningEffort?: string | null
): boolean {
    if (showsDefaultEffortLabel(agentFlavor)) return true
    // A flavor that shows its reasoning effort in the chat without a default level to name — this
    // fork's DSH and Hermes — gets the chip for a real level only ('' is "provider default").
    if (usesSessionModelReasoningEffort(agentFlavor)) return Boolean(reasoningEffort?.trim())
    return supportsEffort(agentFlavor) && Boolean(reasoningEffort?.trim())
}
