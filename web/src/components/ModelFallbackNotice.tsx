import { useState } from 'react'
import { formatModelUnavailableReason } from '@/lib/modelCatalogLabels'
import { sessionModelName } from '@/lib/sessionModelLabel'
import { useTranslation } from '@/lib/use-translation'

type Translate = (key: string, params?: Record<string, string | number>) => string

/** What the hub records when a session could not be started on the model it was planned on, and runs on another one. */
export type ModelFallback = {
    from: string
    fromSourceId: string | null
    to: string
    toSourceId: string | null
    at: number
    reasonCode: string
}

/** What the hub records when its model catalog changed under a running session and the change could not be given to the session's process. */
export type ModelPlanStale = {
    reasonCode: string
    at: number
}

/**
 * The fallback recorded on a session's metadata, if it carries a whole one.
 * Checked field by field: it is read off the wire, and half a record says nothing.
 */
export function readModelFallback(metadata: unknown): ModelFallback | null {
    const value = (metadata as { modelFallback?: unknown } | null | undefined)?.modelFallback
    if (!value || typeof value !== 'object') return null
    const record = value as Record<string, unknown>
    if (typeof record.from !== 'string' || typeof record.to !== 'string' || typeof record.at !== 'number') return null
    return {
        from: record.from,
        to: record.to,
        at: record.at,
        fromSourceId: typeof record.fromSourceId === 'string' ? record.fromSourceId : null,
        toSourceId: typeof record.toSourceId === 'string' ? record.toSourceId : null,
        reasonCode: typeof record.reasonCode === 'string' ? record.reasonCode : '',
    }
}

/** The stale-plan record on a session's metadata, if it carries a whole one. */
export function readModelPlanStale(metadata: unknown): ModelPlanStale | null {
    const value = (metadata as { modelPlanStale?: unknown } | null | undefined)?.modelPlanStale
    if (!value || typeof value !== 'object') return null
    const record = value as Record<string, unknown>
    if (typeof record.reasonCode !== 'string' || typeof record.at !== 'number') return null
    return { reasonCode: record.reasonCode, at: record.at }
}

/** Why a plan went stale, as the hub codes it. A code that is not here is shown as it is. */
const PLAN_STALE_CODES = ['gateway-changed', 'push-failed'] as const

function planStaleReason(t: Translate, code: string): string {
    return (PLAN_STALE_CODES as readonly string[]).includes(code) ? t(`modelCatalog.planStale.reason.${code}`) : code
}

/** The amber notice both records share: a title, a line or two, and the way to close it. */
function Notice(props: { testId: string; title: string; body: string; onDismiss: () => void }) {
    const { t } = useTranslation()
    return (
        <div className="px-3 pt-3" data-testid={props.testId}>
            <div
                role="status"
                className="mx-auto flex w-full max-w-content items-start gap-3 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-[var(--app-text)]"
            >
                <span aria-hidden="true" className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400">
                    {'⚠'}
                </span>
                <div className="min-w-0 flex-1">
                    <div className="font-semibold text-amber-600 dark:text-amber-400">
                        {props.title}
                    </div>
                    <div className="mt-0.5 break-all text-xs text-[var(--app-hint)]">
                        {props.body}
                    </div>
                    <button
                        type="button"
                        onClick={props.onDismiss}
                        className="mt-2 rounded border border-[var(--app-border)] px-2 py-0.5 text-xs font-medium transition-colors hover:bg-[var(--app-subtle-bg)]"
                    >
                        {t('session.modelError.banner.dismiss')}
                    </button>
                </div>
            </div>
        </div>
    )
}

/**
 * What the hub recorded about the model a session runs on, under the
 * conversation's header. Each record is its own notice, and the two are said
 * apart when both are there:
 *
 * - a stale plan: the hub's model catalog changed under the running session
 *   and the change could not be given to its process. It says why, and that a
 *   reopen picks the change up.
 * - a fallback: the session runs on another model than the one it was planned
 *   on. Which one it runs on, which one was planned, and why (the words the
 *   pickers use for the hub's reason code); both models are shown as models,
 *   not as the values they are stored as (dsh's pair, the catalog's `src_…:`),
 *   each with its gateway's name when the page knows the gateway.
 *
 * Either can be closed for the record it was closed on (a later record is said
 * again), and leaves by itself when the hub clears it.
 */
export function ModelFallbackNotice(props: {
    metadata: unknown
    /** The name of the gateway a catalog source id stands for, when the page knows it; null when it does not. */
    gatewayNameOf?: (sourceId: string) => string | null
}) {
    const { t } = useTranslation()
    const fallback = readModelFallback(props.metadata)
    const stale = readModelPlanStale(props.metadata)
    const [closed, setClosed] = useState<{ fallbackAt: number | null; staleAt: number | null }>({ fallbackAt: null, staleAt: null })
    if (!fallback && !stale) return null

    // A model the hub recorded, with its gateway's name when the page knows it. The hub records no model
    // (`to` empty) when it started the session on the machine's own default (a dsh session brought back to
    // the machine's fixed route): that is said in words, not left blank.
    const withGateway = (model: string, sourceId: string | null): string => {
        const name = sessionModelName(model).trim()
        if (!name) return t('modelCatalog.fallback.machineDefault')
        const gateway = sourceId ? props.gatewayNameOf?.(sourceId) ?? null : null
        return gateway ? t('modelCatalog.fallback.modelOnGateway', { model: name, gateway }) : name
    }

    return (
        <>
            {stale && closed.staleAt !== stale.at ? (
                <Notice
                    testId="model-plan-stale-notice"
                    title={t('modelCatalog.planStale.title')}
                    body={t('modelCatalog.planStale.body', { reason: planStaleReason(t, stale.reasonCode) })}
                    onDismiss={() => setClosed((current) => ({ ...current, staleAt: stale.at }))}
                />
            ) : null}
            {fallback && closed.fallbackAt !== fallback.at ? (
                <Notice
                    testId="model-fallback-notice"
                    title={t('modelCatalog.fallback.title')}
                    body={t('modelCatalog.fallback.body', {
                        to: withGateway(fallback.to, fallback.toSourceId),
                        from: withGateway(fallback.from, fallback.fromSourceId),
                        reason: formatModelUnavailableReason(t, fallback.reasonCode),
                    })}
                    onDismiss={() => setClosed((current) => ({ ...current, fallbackAt: fallback.at }))}
                />
            ) : null}
        </>
    )
}
