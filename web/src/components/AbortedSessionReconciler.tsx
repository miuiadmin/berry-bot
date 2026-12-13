import type { ApiClient } from '@/api/client'
import { useAbortedSendReconciler, type AbortedSendProbeTiming } from '@/hooks/mutations/useAbortedSendReconciler'

export default function AbortedSessionReconciler(props: {
    api: ApiClient | null
    sessionId: string
    timing?: AbortedSendProbeTiming
}) {
    useAbortedSendReconciler(props.api, props.sessionId, props.timing)
    return null
}
