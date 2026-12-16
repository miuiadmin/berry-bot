import { createContext } from 'react'

// The outgoing row owns the light until its prompt enters the runtime. A busy
// heartbeat can arrive first; never put the same light on the preceding reply.
export const SuppressReplyLightContext = createContext(false)
export const replyCaption = 'font-sans text-xs font-normal leading-none tabular-nums'

export function ThinkingIndicator({ className }: { className?: string }) {
    return (
        <span
            role="status"
            data-testid="thinking-indicator"
            data-berry-share-action="true"
            className={`inline-flex shrink-0 items-center gap-1.5 ${className ?? ''}`}
        >
            <span aria-hidden="true" className="h-2.5 w-2.5 shrink-0 rounded-full bg-[#007AFF] animate-pulse motion-reduce:animate-none" />
            <span lang="en" className={`${replyCaption} whitespace-nowrap text-[#007AFF]`}>Thinking</span>
        </span>
    )
}
