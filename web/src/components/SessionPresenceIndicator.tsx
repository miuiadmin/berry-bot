import { useTranslation } from '@/lib/use-translation'

/**
 * Whether the machine behind this session is reachable, above the session's title.
 *
 * It was one dot next to the composer until it was split: the connection light belongs to the session (it is the same
 * fact on every scroll position, and it is what the title is about), while the agent's own "working" light belongs to
 * the reply it is writing. Same colours as before — green reachable, grey not.
 */
export function SessionPresenceIndicator({ active }: { active: boolean }) {
    const { t } = useTranslation()
    const label = active ? t('misc.online') : t('misc.offline')
    return (
        <span
            data-testid="session-presence"
            data-active={active ? 'true' : 'false'}
            className="inline-flex min-w-0 items-center gap-1.5"
            title={label}
        >
            <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${active ? 'bg-[#34C759]' : 'bg-[#999]'}`}
            />
            <span className={`truncate text-[11px] leading-none ${active ? 'text-[#34C759]' : 'text-[#999]'}`}>
                {label}
            </span>
        </span>
    )
}