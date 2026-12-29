import { Fragment, useEffect, useMemo, useState, type ComponentProps, type ReactNode, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { MessagePrimitive, useAuiState } from '@assistant-ui/react'
import { useTranslation } from '@/lib/use-translation'

/**
 * Assistant-ui joins consecutive assistant blocks into one rendered card, so a
 * long agent turn with hundreds of tool calls / text segments is a single
 * thread message. The thread's row window cannot bound what is inside such a
 * message; mounting every part at once is where the remaining open long task
 * lives (mounted rows = 6 while `nodes` is in the thousands).
 *
 * For a message with more parts than this, render its tail first; earlier
 * parts mount when the reader asks for them (or all at once for a search
 * target / share snapshot). Normal messages keep the stock Content path.
 */
export const ASSISTANT_MESSAGE_VISIBLE_PARTS = 16

type PartComponents = NonNullable<ComponentProps<typeof MessagePrimitive.Content>['components']>

export function AssistantMessageContent(props: {
    components: PartComponents
    rootRef?: RefObject<HTMLElement | null>
    expandForTarget?: boolean
}) {
    const { t } = useTranslation()
    const partTypesKey = useAuiState((state) => state.message.parts.map((part) => part.type).join('\u0000'))
    const types = useMemo(() => (partTypesKey ? partTypesKey.split('\u0000') : []), [partTypesKey])
    const total = types.length
    const [windowStart, setWindowStart] = useState<number | null>(null)
    const [expandAll, setExpandAll] = useState(false)

    useEffect(() => {
        if (!props.expandForTarget) return
        setExpandAll(true)
    }, [props.expandForTarget])

    useEffect(() => {
        const root = props.rootRef?.current
        if (!root) return
        const onExpand = () => {
            flushSync(() => {
                setExpandAll(true)
                setWindowStart(0)
            })
        }
        root.addEventListener('berry-expand-all-parts', onExpand)
        return () => root.removeEventListener('berry-expand-all-parts', onExpand)
    }, [props.rootRef])

    if (total <= ASSISTANT_MESSAGE_VISIBLE_PARTS) {
        return <MessagePrimitive.Content components={props.components} />
    }

    const defaultStart = Math.max(0, total - ASSISTANT_MESSAGE_VISIBLE_PARTS)
    const start = expandAll ? 0 : windowStart === null ? defaultStart : Math.min(Math.max(0, windowStart), total)

    const rendered: ReactNode[] = []
    if (start > 0) {
        rendered.push(
            <button
                key="earlier-parts"
                type="button"
                data-berry-show-earlier-parts="true"
                onClick={() => setWindowStart(Math.max(0, start - ASSISTANT_MESSAGE_VISIBLE_PARTS))}
                className="my-1 self-start rounded-md px-2 py-1 text-xs text-[var(--app-link)] transition-colors hover:bg-[var(--app-subtle-bg)]"
            >
                {t('message.showEarlierParts', { count: start })}
            </button>,
        )
    }

    let index = start
    while (index < total) {
        const type = types[index]
        if (type === 'reasoning' || type === 'tool-call') {
            let end = index
            while (end + 1 < total && types[end + 1] === type) end += 1
            const parts: ReactNode[] = []
            for (let partIndex = index; partIndex <= end; partIndex += 1) {
                parts.push(
                    <MessagePrimitive.PartByIndex
                        key={partIndex}
                        index={partIndex}
                        components={props.components}
                    />,
                )
            }
            const Group = (type === 'reasoning' ? props.components.ReasoningGroup : props.components.ToolGroup) as
                | React.ComponentType<{ startIndex: number; endIndex: number; children: ReactNode }>
                | undefined
            rendered.push(
                Group
                    ? <Group key={`${type}-${index}`} startIndex={index} endIndex={end}>{parts}</Group>
                    : <Fragment key={`${type}-${index}`}>{parts}</Fragment>,
            )
            index = end + 1
        } else {
            rendered.push(
                <MessagePrimitive.PartByIndex
                    key={`part-${index}`}
                    index={index}
                    components={props.components}
                />,
            )
            index += 1
        }
    }
    return <>{rendered}</>
}
