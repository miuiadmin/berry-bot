import { useNavigate } from '@tanstack/react-router'
import { useTranslation } from '@/lib/use-translation'
import { useAppearance } from '@/hooks/useTheme'
import { useFontScale } from '@/hooks/useFontScale'
import { useComposerEnterBehavior } from '@/hooks/useComposerEnterBehavior'
import { useAppContext } from '@/lib/app-context'
import { isCoreModeEnabled } from '@/core-bridge/config'
import { settingsCategories } from '@/routes/settings/categories'
import { ChevronRightIcon } from './SettingsPrimitives'

const OWNER_ONLY_CATEGORIES = new Set(['models', 'storage', 'usage'])
// Berry 2.1 (`W4-5` / `CB-06`): hide retired legacy Voice & SQLite Storage tabs in Rust core mode.
const CORE_RETIRED_CATEGORIES = new Set(['voice', 'storage'])

export function getNamespaceFromToken(token: string): string | null {
    try {
        const payload = token.split('.')[1]
        if (!payload) return null
        const base64 = payload.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(payload.length / 4) * 4, '=')
        const decoded = JSON.parse(atob(base64)) as { ns?: unknown }
        return typeof decoded.ns === 'string' ? decoded.ns : null
    } catch {
        return null
    }
}

export function SettingsNav(props: { activeId?: string; mobile?: boolean }) {
    const navigate = useNavigate()
    const { token } = useAppContext()
    const { t, locale } = useTranslation()
    const { appearance } = useAppearance()
    const { fontScale } = useFontScale()
    const { composerEnterBehavior } = useComposerEnterBehavior()

    const summaries: Record<string, string> = {
        general: locale === 'zh-CN' ? '简体中文' : locale === 'ru' ? 'Русский' : locale === 'ja' ? '日本語' : 'English',
        display: `${t(`settings.display.appearance.${appearance}`)} · ${Math.round(fontScale * 100)}%`,
        chat: t(`settings.chat.enterBehavior.${composerEnterBehavior}`),
        voice: t('settings.hub.voice.summary'),
        machines: t('settings.hub.machines.summary'),
        health: t('settings.hub.health.summary'),
        models: t('settings.models.summary'),
        storage: t('settings.storage.summary'),
        usage: t('settings.usage.summary'),
        about: `v${__APP_VERSION__}`,
    }
    const coreMode = isCoreModeEnabled()
    const visibleCategories = settingsCategories.filter((category) =>
        (!coreMode || !CORE_RETIRED_CATEGORIES.has(category.id))
        && (!OWNER_ONLY_CATEGORIES.has(category.id) || getNamespaceFromToken(token) === 'default')
    )

    return (
        <nav aria-label={t('settings.title')} className={props.mobile ? 'divide-y divide-[var(--app-divider)]' : 'space-y-1 p-3'}>
            {visibleCategories.map((category) => {
                const active = props.activeId === category.id
                // A category marked `nested` is drawn indented under the one before it.
                const nested = 'nested' in category && category.nested === true
                return (
                    <button
                        key={category.id}
                        type="button"
                        onClick={() => navigate({ to: category.path })}
                        aria-current={active ? 'page' : undefined}
                        className={props.mobile
                            ? `flex min-h-16 w-full items-center gap-3 py-3 text-left transition-colors hover:bg-[var(--app-subtle-bg)] ${nested ? 'pl-7 pr-3' : 'px-3'}`
                            : `flex w-full items-center rounded-lg py-2.5 text-left transition-colors ${nested ? 'pl-5 pr-2' : 'px-3'} ${active ? 'bg-[var(--app-subtle-bg)] text-[var(--app-link)]' : 'text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)]'}`}
                    >
                        <span className="min-w-0 flex-1">
                            <span className={`block ${nested ? 'text-sm' : 'font-medium'}`}>{t(category.titleKey)}</span>
                            {props.mobile && summaries[category.id] ? <span className="mt-0.5 block truncate text-sm text-[var(--app-hint)]">{summaries[category.id]}</span> : null}
                        </span>
                        {props.mobile ? <ChevronRightIcon className="h-4 w-4 text-[var(--app-hint)]" /> : null}
                    </button>
                )
            })}
        </nav>
    )
}
