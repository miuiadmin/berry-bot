/**
 * Shared helpers for Task tool child rendering.
 * Used by both ToolCard.tsx (summary) and trace.tsx (trace section).
 */
import React from 'react'
import type { ToolCallBlock } from '@/chat/types'
import type { SessionMetadataSummary } from '@/types/api'
import { getToolPresentation } from '@/components/ToolCard/knownTools'
import { truncate } from '@/lib/toolInputUtils'
import { useToolSemantic } from './ToolSemanticsProvider'

export function TaskChildLabel({ child, metadata, t }: {
    child: ToolCallBlock
    metadata: SessionMetadataSummary | null
    t: (key: string, params?: Record<string, string | number>) => string
}) {
    const name = useToolSemantic(child.tool)?.canonicalName ?? child.tool.name
    const presentation = getToolPresentation({
        toolName: name,
        input: child.tool.input,
        result: child.tool.result,
        childrenCount: child.children.length,
        description: child.tool.nativeTitle ?? child.tool.description,
        metadata,
    }, t)

    if (presentation.subtitle) {
        return truncate(`${presentation.title}: ${presentation.subtitle}`, 140)
    }

    return presentation.title
}

function TaskStateGlyph(props: { className: string; children: React.ReactNode }): React.JSX.Element {
    return (
        <span className={`inline-flex items-center justify-center ${props.className}`}>
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="h-3.5 w-3.5">
                {props.children}
            </svg>
        </span>
    )
}

export function TaskStateIcon(props: { state: ToolCallBlock['tool']['state'] }): React.JSX.Element {
    if (props.state === 'completed') {
        return (
            <TaskStateGlyph className="text-[var(--app-badge-success-text)]">
                <circle cx="8" cy="8" r="6" />
                <path d="M5.2 8.3l1.8 1.8 3.8-4" />
            </TaskStateGlyph>
        )
    }
    if (props.state === 'error') {
        return (
            <TaskStateGlyph className="text-[var(--app-badge-error-text)]">
                <circle cx="8" cy="8" r="6" />
                <path d="M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8" />
            </TaskStateGlyph>
        )
    }
    if (props.state === 'pending') {
        return (
            <TaskStateGlyph className="text-[var(--app-badge-warning-text)]">
                <rect x="4.5" y="7" width="7" height="6" rx="1.5" />
                <path d="M6 7V5.8a2 2 0 0 1 4 0V7" />
            </TaskStateGlyph>
        )
    }
    return (
        <TaskStateGlyph className="text-[var(--app-fg-subtlest)]">
            <circle cx="8" cy="8" r="6" />
            <path d="M8 2v2M8 12v2M2 8h2M12 8h2" opacity="0.6" />
        </TaskStateGlyph>
    )
}
