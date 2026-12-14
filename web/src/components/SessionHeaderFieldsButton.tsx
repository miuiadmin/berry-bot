import * as Popover from '@radix-ui/react-popover'
import { useTranslation } from '@/lib/use-translation'
import {
    useSessionHeaderMetadata,
    type SessionHeaderMetadataKey,
} from '@/hooks/useSessionHeaderMetadata'

/**
 * "Show only …": the header's own field picker, beside the metadata it governs.
 *
 * The line under the title carries the agent, its project and whatever else the reader asked for, and a narrow window
 * simply runs out of room for it. Rather than hiding fields the reader cannot get back without opening Settings, the
 * picker sits where the fields are: the same switches as Settings → Display → session header, one popover away.
 */
const FIELDS: ReadonlyArray<{ key: SessionHeaderMetadataKey; labelKey: string }> = [
    { key: 'agent', labelKey: 'settings.display.sessionHeader.agent' },
    { key: 'project', labelKey: 'settings.display.sessionHeader.project' },
    { key: 'model', labelKey: 'settings.display.sessionHeader.model' },
    { key: 'reasoning', labelKey: 'settings.display.sessionHeader.reasoning' },
    { key: 'fastMode', labelKey: 'settings.display.sessionHeader.fastMode' },
    { key: 'machine', labelKey: 'settings.display.sessionHeader.machine' },
    { key: 'lastActive', labelKey: 'settings.display.sessionHeader.lastActive' },
    { key: 'createdAt', labelKey: 'settings.display.sessionHeader.createdAt' },
    { key: 'updatedAt', labelKey: 'settings.display.sessionHeader.updatedAt' },
    { key: 'worktree', labelKey: 'settings.display.sessionHeader.worktree' },
    { key: 'showLabels', labelKey: 'settings.display.sessionHeader.showLabels' },
]

function SlidersIcon() {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-3.5 w-3.5" aria-hidden="true">
            <path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h10M18 18h2" />
            <circle cx="16" cy="6" r="2" />
            <circle cx="10" cy="12" r="2" />
            <circle cx="16" cy="18" r="2" />
        </svg>
    )
}

export function SessionHeaderFieldsButton() {
    const { t } = useTranslation()
    const { preferences, setPreference } = useSessionHeaderMetadata()
    const label = t('session.headerFields')

    return (
        <Popover.Root>
            <Popover.Trigger asChild>
                <button
                    type="button"
                    data-testid="session-header-fields"
                    aria-label={label}
                    title={label}
                    className="flex h-5 shrink-0 items-center gap-1 rounded px-1 text-[11px] leading-none text-[var(--app-hint)] transition-colors hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--app-link)]"
                >
                    <SlidersIcon />
                    <span className="hidden md:inline">{label}</span>
                </button>
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content
                    side="bottom"
                    align="end"
                    sideOffset={6}
                    collisionPadding={8}
                    className="z-50 w-60 rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] p-1 shadow-lg"
                >
                    <p className="px-2 pb-1 pt-1 text-[11px] font-medium text-[var(--app-hint)]">
                        {t('session.headerFields')}
                    </p>
                    <div role="group" aria-label={label} className="flex flex-col">
                        {FIELDS.map((field) => {
                            const checked = preferences[field.key]
                            return (
                                <button
                                    key={field.key}
                                    type="button"
                                    role="menuitemcheckbox"
                                    aria-checked={checked}
                                    onClick={() => setPreference(field.key, !checked)}
                                    className="flex min-h-9 w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-sm text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--app-link)]"
                                >
                                    <span className="min-w-0 truncate">{t(field.labelKey)}</span>
                                    <span
                                        aria-hidden="true"
                                        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${checked
                                            ? 'border-[var(--app-link)] bg-[var(--app-link)] text-white'
                                            : 'border-[var(--app-border)]'}`}
                                    >
                                        {checked ? (
                                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" className="h-3 w-3"><path d="M20 6 9 17l-5-5" /></svg>
                                        ) : null}
                                    </span>
                                </button>
                            )
                        })}
                    </div>
                </Popover.Content>
            </Popover.Portal>
        </Popover.Root>
    )
}