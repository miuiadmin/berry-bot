import { useEffect, useState } from 'react'
import type { ApiClient } from '@/api/client'
import { loadFullMessage } from '@/lib/windowStoreBridge'

/**
 * Automatically fetches full message payloads in-place via `loadFullMessage`
 * when a collapsible card (ToolCard / ToolGroupCard / ReasoningGroup) whose
 * backing messages carry `truncatedContent` is expanded by the user.
 *
 * Returns a non-blocking loading flag so the caller can show a subtle indicator
 * while continuing to display the existing truncated preview immediately.
 */
export function useExpandTruncatedMessages(
    api: ApiClient | null | undefined,
    sessionId: string | null | undefined,
    expanded: boolean,
    truncatedMessageIds: readonly string[] | undefined,
): boolean {
    const [loading, setLoading] = useState(false)
    const idsKey = truncatedMessageIds && truncatedMessageIds.length > 0
        ? truncatedMessageIds.join('\u0000')
        : ''

    useEffect(() => {
        if (!expanded || !api || !sessionId || !idsKey) {
            setLoading(false)
            return
        }

        const ids = idsKey.split('\u0000').filter(Boolean)
        if (ids.length === 0) {
            setLoading(false)
            return
        }

        let cancelled = false
        setLoading(true)
        void Promise.allSettled(
            ids.map((messageId) => loadFullMessage(api, sessionId, messageId))
        ).finally(() => {
            if (!cancelled) {
                setLoading(false)
            }
        })

        return () => {
            cancelled = true
        }
    }, [api, expanded, idsKey, sessionId])

    return loading
}
