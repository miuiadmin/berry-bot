import { flushTapSync } from '@assistant-ui/tap'
import { useCallback } from 'react'
import type { Suggestion } from '@/hooks/useActiveSuggestions'
import type { MessageDeliveryMode } from '@berry/protocol'

export interface TextInputState {
    text: string
    selection: { start: number; end: number }
}

export function getComposerEscapeAction(input: {
    hasSuggestions: boolean
    showSettings?: boolean
    threadIsRunning: boolean
    isExpanded: boolean
}): 'dismissSettings' | 'clearSuggestions' | 'abort' | 'collapse' | null {
    if (input.showSettings) return 'dismissSettings'
    if (input.hasSuggestions) return 'clearSuggestions'
    if (input.threadIsRunning) return 'abort'
    if (input.isExpanded) return 'collapse'
    return null
}

/**
 * One rejected send.  `id` is bumped per failure so two failures with the
 * same `text` still trigger a fresh restore (the dedupe key is the id, not
 * the text).
 *
 * - `text` is the original input that should be put back into the composer.
 * - `message` is the user-facing error string we render inline.
 * - `scheduledAt` is the absolute epoch-ms the rejected send was bound for,
 *   or null for an immediate send.  When non-null, the composer also
 *   restores the schedule via `onSchedule` so the operator can edit and
 *   retry without silently downgrading a scheduled send to immediate.
 * - `action` is an optional recovery affordance rendered as a button next
 *   to the message.  Used by the inactive-session branch (#918) to expose
 *   a one-click Reopen.  Other failure modes (5xx, network, generic 4xx)
 *   leave this null and only render the message.
 *
 * Owned by the route component (`router.tsx`); the composer is a pure
 * consumer that:
 *  1. restores the text once per `id` via `api.composer().setText`,
 *  2. restores the schedule (if any) via `onSchedule`, and
 *  3. shows a red ring + inline message until the user types or sends.
 */
export type ComposerSendError = {
    id: number
    text: string
    message: string
    scheduledAt: number | null
    /** False for guards that reject before the underlying message mutation starts. */
    mutationStarted: boolean
    /** Wire mode retained for retry/error provenance; composer rendering is mode-agnostic. */
    deliveryMode?: MessageDeliveryMode
    /** True once the user has retried; retain UI but never restore this id again. */
    restoreSuppressed: boolean
    /** The local id of the row that went up for this send, when one did (see `onSendErrorNotRestored`). */
    localId?: string | null
    action?: {
        label: string
        onClick: () => void
        pending?: boolean
    } | null
}

type RichComposerBridgeApi = {
    composer: () => {
        setText: (text: string) => void
    }
}

/**
 * The custom rich contenteditable must follow ComposerPrimitive.Input's
 * synchronous composer-write contract. Kept separate so its callback identity
 * is stable across unrelated HappyComposer renders and directly testable.
 */
export function useRichComposerBridge(
    api: RichComposerBridgeApi,
    setInputState: (state: TextInputState) => void,
    sendError: ComposerSendError | null,
    onClearSendError?: () => void,
    onUserEdit?: () => void,
) {
    const onValueChange = useCallback((text: string) => {
        flushTapSync(() => {
            api.composer().setText(text)
        })
    }, [api])

    const onMirrorChange = useCallback((state: TextInputState) => {
        setInputState(state)
    }, [setInputState])

    const onEdit = useCallback(() => {
        onUserEdit?.()
        if (sendError && onClearSendError) onClearSendError()
    }, [sendError, onClearSendError, onUserEdit])

    return { onValueChange, onMirrorChange, onEdit }
}

export const defaultSuggestionHandler = async (): Promise<Suggestion[]> => []

/** True when composer text/attachment ids match a pre-park snapshot. */
export function composerParkSnapshotUnchanged(
    snapshot: { text: string; attachments: readonly { id: string }[] },
    current: { text: string; attachments: readonly { id: string }[] },
): boolean {
    return current.text === snapshot.text
        && current.attachments.length === snapshot.attachments.length
        && current.attachments.every(
            (attachment, index) => attachment.id === snapshot.attachments[index]?.id,
        )
}

/**
 * Prefer session `selectedModelVariant` only when it is still among the rows
 * currently shown. After a multi-variant base switch, session state can lag
 * while `cursorDrillDownDefaultVariant` already points at the new base's
 * default — stale variants must not win highlight.
 */
export function resolveVisibleModelEffortSelectedValue(args: {
    options: ReadonlyArray<{ value: string }> | null | undefined
    selectedModelVariant?: string | null
    cursorDrillDownDefaultVariant?: string | null
    model?: string | null
}): string | null | undefined {
    const {
        options,
        selectedModelVariant,
        cursorDrillDownDefaultVariant,
        model
    } = args
    const selectedVisibleVariant = options?.some((option) => option.value === selectedModelVariant)
        ? selectedModelVariant
        : null
    return selectedVisibleVariant ?? cursorDrillDownDefaultVariant ?? model
}

export function getNextEffortOption<T extends { value: string | null }>(
    options: readonly T[], current: string | null | undefined, action: 'cycle' | 'decrease' | 'increase',
): T | undefined {
    const levels = action === 'cycle' ? options : options.filter((option) => option.value !== null)
    if (levels.length < 2) return undefined
    const currentIndex = levels.findIndex((option) => option.value === (current ?? null))
    if (action === 'cycle') return levels[(currentIndex + 1) % levels.length]
    // When a provider does not report its default level, choose the explicit limit in the requested direction.
    if (currentIndex < 0) return action === 'decrease' ? levels[0] : levels.at(-1)

    const nextIndex = action === 'decrease' ? currentIndex - 1 : currentIndex + 1
    return levels[nextIndex] ?? levels[currentIndex]
}
