import { clearDraft, getDraft, getDraftRevision, saveDraft } from '@/lib/composer-drafts'
import { transferComposerDraftThenNavigate } from '@/lib/composer-draft-transfer'
import { getLiveComposerDraft } from './useComposerDraft'

export function appendTranscript(text: string, transcript: string): string {
    const addition = transcript.trim()
    if (!addition) return text
    if (!text) return addition
    return `${text}${/\s$/.test(text) ? '' : ' '}${addition}`
}

export function transferVoiceDraftAfterSend(
    sourceSessionId: string,
    targetSessionId: string,
    draftAtStart: string,
    draftRevisionAtStart: number,
    onResolved?: (sessionId: string) => void,
): Promise<void> {
    return transferComposerDraftThenNavigate(sourceSessionId, targetSessionId, () => {
        getLiveComposerDraft(targetSessionId)?.setText(getDraft(targetSessionId))
        onResolved?.(targetSessionId)
    }, [], { preserveTargetAttachments: true, textOverride: (sampledSource) => {
        const sourceDraft = getLiveComposerDraft(sourceSessionId)?.getText() ?? sampledSource
        const followUp = sourceDraft === draftAtStart && getDraftRevision(sourceSessionId) === draftRevisionAtStart ? '' : sourceDraft
        return targetSessionId === sourceSessionId
            ? followUp
            : appendTranscript(getLiveComposerDraft(targetSessionId)?.getText() ?? getDraft(targetSessionId), followUp)
    } })
}

export function recoverFailedVoiceSend(args: {
    mounted: boolean
    getCurrentText: () => string
    onTextChange: (text: string) => void
    recoverySessionId: string
    initialText: string
    failedText: string
    draftAtStart: string
    draftRevisionAtStart: number
    sourceSessionId?: string
    sourceDraftAtStart?: string
}): void {
    const target = getLiveComposerDraft(args.recoverySessionId)
    const liveReplacement = target?.getText() ?? (args.mounted ? args.getCurrentText() : undefined)
    const replaceLiveText = target?.setText ?? (args.mounted ? args.onTextChange : undefined)
    const sourceSessionId = args.sourceSessionId !== args.recoverySessionId
        ? args.sourceSessionId
        : undefined
    const persistedDraft = getDraft(args.recoverySessionId)
    const edited = getDraftRevision(args.recoverySessionId) !== args.draftRevisionAtStart
    let replacement = liveReplacement !== undefined
        ? liveReplacement !== args.initialText || edited ? liveReplacement : ''
        : persistedDraft !== args.draftAtStart || edited ? persistedDraft : ''
    if (sourceSessionId) {
        replacement = target?.getText() ?? persistedDraft
        const sourceDraft = getLiveComposerDraft(sourceSessionId)?.getText()
            ?? (args.mounted ? args.getCurrentText() : getDraft(sourceSessionId))
        if (sourceDraft && ((sourceDraft !== args.sourceDraftAtStart && sourceDraft !== args.initialText)
            || getDraftRevision(sourceSessionId) !== args.draftRevisionAtStart)) {
            replacement = appendTranscript(replacement, sourceDraft)
        }
    }
    const merged = appendTranscript(replacement, args.failedText)
    saveDraft(args.recoverySessionId, merged)
    replaceLiveText?.(merged)
    if (sourceSessionId) clearDraft(sourceSessionId)
}

export type DictationPendingSendOptions = {
    resolveSessionId?: (sessionId: string) => Promise<{ sessionId: string; resumed: boolean }>
    onSessionResolved?: (sessionId: string) => void
}
