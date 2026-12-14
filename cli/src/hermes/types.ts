import type { PermissionMode } from '@berry/protocol/types'

export type HermesMode = {
    /** Opaque ACP config-option value (Hermes: `provider:model` picker id).
     * null = explicit reset to the server default ("Default" in the picker);
     * undefined = no preference (keep whatever the backend is running). */
    model?: string | null
    /** Reasoning-effort preference for the turn ('reasoning_effort' config
     * option, category thought_level; Hermes vocabulary none/minimal/low/
     * medium/high/xhigh/max/ultra). null = the picker's "Default" reset,
     * mapped to Hermes's 'default' (provider default); undefined = no
     * change. */
    modelReasoningEffort?: string | null
    /** Berry Bot permission mode attached to the outgoing turn. undefined = the
     * session default ('default'); the launcher pushes changes to Hermes via
     * session/set_mode before prompting. */
    permissionMode?: PermissionMode
    /** Inline image attachments upgraded to ACP image content blocks at
     * prompt time (see utils/hermesPromptContent). Part of the mode so the
     * queue's mode hash separates image-carrying turns: collectBatch only
     * keeps the first item's mode, so an image message must never merge
     * into a batch whose mode would silently drop its images. */
    imageAttachments?: HermesImageAttachment[]
}

/** Image attachment metadata traveling with a queued turn. The file is read
 * (authorized per session) only at prompt time, when the backend's
 * advertised image capability is known. */
export type HermesImageAttachment = {
    /** Registered upload path. */
    path: string
    mimeType: string
    /** Decoded size from the upload metadata, used to pre-check the Hermes
     * 512 KiB inline cap before reading the file. */
    size?: number
    filename?: string
}

/** Mode attached to an outgoing turn. The model preference is three-state:
 *  undefined = nothing requested yet (ordinary turns carry no model field at
 *  all), null = the picker's explicit "Default" reset, string = a concrete
 *  model. Collapsing undefined into null would make every ordinary turn look
 *  like a reset request when no model is known. The permission mode is only
 *  attached once the session state carries one, so ordinary turns stay lean;
 *  the reasoning-effort preference rides the same three-state rule. */
export function hermesModeForPreference(
    model: string | null | undefined,
    permissionMode?: PermissionMode,
    modelReasoningEffort?: string | null
): HermesMode {
    const mode: HermesMode = model === undefined ? {} : { model }
    if (permissionMode !== undefined) {
        mode.permissionMode = permissionMode
    }
    if (modelReasoningEffort !== undefined) {
        mode.modelReasoningEffort = modelReasoningEffort
    }
    return mode
}
