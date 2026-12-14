import { useIsFetching, useQueryClient } from '@tanstack/react-query'
import type { ModelCallAuditRow, ModelCallReasonCode, ModelCatalogMachineStatus, ModelCatalogSourceView } from '@berry/protocol/modelCatalog'
import { formatDuration } from '@/chat/presentation'
import type { ApiClient } from '@/api/client'
import { useModelCatalogCalls } from '@/hooks/queries/useModelCatalog'
import { formatStorageBytes } from '@/lib/machineHealth'
import type { en } from '@/lib/locales'
import { useTranslation } from '@/lib/use-translation'

type Translate = (key: string, params?: Record<string, string | number>) => string

const HINT_CLASS = 'text-[var(--app-hint)]'
const ERROR_CLASS = 'text-red-600 dark:text-red-400'
const REFRESH_BUTTON_CLASS = 'shrink-0 rounded-lg border border-[var(--app-border)] px-3 py-1.5 text-sm font-medium text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] disabled:opacity-50'

/**
 * How a call ended: green when it went through, grey when the session stopped
 * waiting, red when it failed, amber when the hub would not pass it on at all.
 */
const END_CLASS: Record<ModelCallAuditRow['end'], string> = {
    ok: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
    cancelled: 'border-[var(--app-border)] bg-[var(--app-subtle-bg)] text-[var(--app-hint)]',
    error: 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-400',
    refused: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400',
}

/** A stamp that tells one day's calls from the day before's, on the viewer's own clock: `12-05 14:32:05`. */
export function formatCallTime(at: number): string {
    const date = new Date(at)
    const pad = (value: number) => String(value).padStart(2, '0')
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Under a second in milliseconds, then as long as it took (`8.2s`, `2m 5s`). */
export function formatCallDuration(ms: number): string {
    return ms < 1000 ? `${ms} ms` : formatDuration(ms)
}

/**
 * How a call ended for the eye. The hub marks a call the gateway answered
 * 4xx / 5xx as an error; the status is looked at as well, so such a call is
 * never drawn as done whatever its `end` says. A 3xx is not an error.
 */
export function callTone(call: ModelCallAuditRow): ModelCallAuditRow['end'] {
    return (call.status ?? 0) >= 400 ? 'error' : call.end
}

const GATEWAY_STATUS_CODE = /^gateway-(\d{3})$/

/**
 * The status the gateway answered with, when the hub has one for the call:
 * from the row, or from the code of a row that kept only that. Null when
 * nothing was heard from the gateway.
 */
export function callGatewayStatus(call: ModelCallAuditRow): number | null {
    if (typeof call.status === 'number') return call.status
    const match = call.reasonCode ? GATEWAY_STATUS_CODE.exec(call.reasonCode) : null
    return match ? Number(match[1]) : null
}

/** The hub's codes that never have a row of their own: the hub only counts them. */
type CountedOnlyReason = 'no-token' | 'rate-limited-session' | 'rate-limited-address'

/**
 * Every reason code the hub keeps a row for, with the key of the page's
 * sentence for it. The type is checked three ways: a code the hub adds later
 * stops the type check until it has its sentence here; a key must be that
 * code's own key; and the English dictionary must have it. (`gateway-<status>`
 * is not a code of this list: the status itself is said.)
 */
const REASON_KEY_OF: { [K in Exclude<ModelCallReasonCode, `gateway-${number}` | CountedOnlyReason>]: `modelCatalog.calls.reason.${K}` & keyof typeof en } = {
    'token-unknown': 'modelCatalog.calls.reason.token-unknown',
    'token-expired': 'modelCatalog.calls.reason.token-expired',
    'gateway-not-given': 'modelCatalog.calls.reason.gateway-not-given',
    'gateway-unknown': 'modelCatalog.calls.reason.gateway-unknown',
    'body-too-large': 'modelCatalog.calls.reason.body-too-large',
    'holder-offline': 'modelCatalog.calls.reason.holder-offline',
    'holder-relay-disconnected': 'modelCatalog.calls.reason.holder-relay-disconnected',
    'holder-not-connected': 'modelCatalog.calls.reason.holder-not-connected',
    'runner-not-admitted': 'modelCatalog.calls.reason.runner-not-admitted',
    'runner-no-key': 'modelCatalog.calls.reason.runner-no-key',
    'runner-ack-timeout': 'modelCatalog.calls.reason.runner-ack-timeout',
    'gateway-unreachable': 'modelCatalog.calls.reason.gateway-unreachable',
    'gateway-unreachable-timeout': 'modelCatalog.calls.reason.gateway-unreachable-timeout',
    'gateway-unreachable-tls': 'modelCatalog.calls.reason.gateway-unreachable-tls',
    'gateway-first-byte-timeout': 'modelCatalog.calls.reason.gateway-first-byte-timeout',
    'gateway-stream-idle-timeout': 'modelCatalog.calls.reason.gateway-stream-idle-timeout',
    'holder-went-away': 'modelCatalog.calls.reason.holder-went-away',
    'holder-frame-dropped': 'modelCatalog.calls.reason.holder-frame-dropped',
    'hub-time-limit': 'modelCatalog.calls.reason.hub-time-limit',
    'catalog-switched-off': 'modelCatalog.calls.reason.catalog-switched-off',
    'runner-error': 'modelCatalog.calls.reason.runner-error',
    cancelled: 'modelCatalog.calls.reason.cancelled',
}

/**
 * Why the call did not end well, in the page's words by the hub's reason
 * code. Null when the gateway's status says it all (`gateway-<status>`). The
 * hub's own sentence for a row from before the hub kept codes, and for a code
 * the page has no words for.
 */
export function callReasonText(t: Translate, call: ModelCallAuditRow): string | null {
    const code = call.reasonCode ?? null
    if (code === null) return call.reason
    if (GATEWAY_STATUS_CODE.test(code)) return null
    const key = Object.hasOwn(REASON_KEY_OF, code) ? (REASON_KEY_OF as Record<string, string>)[code] : undefined
    return key ? t(key) : (call.reason ?? code)
}

/**
 * One call: when, to which gateway and model, how it ended (and, when it did
 * not end well, the gateway's status and why), which machine the hub was
 * waiting on when it refused, and how much went both ways.
 */
function CallRow(props: { call: ModelCallAuditRow; gatewayName: string; providerName: string }) {
    const { t } = useTranslation()
    const { call } = props
    // A refused call never left the hub: nothing was sent or received, and it took no time.
    const counts = call.end !== 'refused'
    const tone = callTone(call)
    const status = callGatewayStatus(call)
    const reason = callReasonText(t, call)
    // Of a refusal the hub names the machine that holds the gateway's key, the one it was waiting on.
    const waitedFor = call.end === 'refused' && call.provider ? props.providerName : null
    return (
        <li className="py-2" data-testid="model-call-row">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="font-mono text-xs text-[var(--app-hint)]">{formatCallTime(call.at)}</span>
                <span className="min-w-0 break-all text-sm text-[var(--app-fg)]">
                    <span className="font-medium">{props.gatewayName}</span>
                    <span className={HINT_CLASS}> · </span>
                    <span className="font-medium">{call.model ?? '—'}</span>
                </span>
                <span className={`ml-auto inline-flex shrink-0 items-center rounded-md border px-1.5 py-0.5 text-[11px] leading-tight ${END_CLASS[tone]}`}>
                    {t(`modelCatalog.calls.end.${tone}`)}
                </span>
            </div>
            {status !== null || reason || waitedFor || counts ? (
                <div className={`mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5 text-xs leading-snug ${HINT_CLASS}`}>
                    {/* What the gateway answered, when it answered. */}
                    {status !== null ? <span>{t('modelCatalog.calls.gatewayStatus', { status })}</span> : null}
                    {/* Why it did not end well: the page's words by the hub's reason code. */}
                    {reason ? <span>{reason}</span> : null}
                    {waitedFor ? <span>{t('modelCatalog.calls.provider', { machine: waitedFor })}</span> : null}
                    {counts ? (
                        <>
                            {/* What the session sent the gateway (its request), and what came back (the answer). */}
                            <span>{t('modelCatalog.calls.sent', { size: formatStorageBytes(call.bytesIn) })}</span>
                            <span>{t('modelCatalog.calls.received', { size: formatStorageBytes(call.bytesOut) })}</span>
                            <span>{formatCallDuration(call.ms)}</span>
                        </>
                    ) : null}
                </div>
            ) : null}
        </li>
    )
}

/** The calls of one machine, newest first; asks again by itself while the page is open. */
function MachineCalls(props: {
    api: ApiClient | null
    machine: ModelCatalogMachineStatus
    sources: readonly ModelCatalogSourceView[]
    machines: readonly ModelCatalogMachineStatus[]
}) {
    const { t } = useTranslation()
    const { machine } = props
    const query = useModelCatalogCalls(props.api, machine.machineId)
    const calls = query.data?.calls ?? []
    return (
        <div className="px-3 py-3" data-testid={`model-calls-${machine.machineId}`}>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-sm font-medium text-[var(--app-fg)]">{machine.name}</span>
                {/* The dot says online the way the machine list does; grey when away. */}
                <span
                    aria-hidden="true"
                    className={`inline-block h-2 w-2 shrink-0 rounded-full ${machine.online ? 'bg-emerald-500' : 'bg-[var(--app-border)]'}`}
                />
                <span className={`text-xs ${machine.online ? 'text-emerald-700 dark:text-emerald-400' : HINT_CLASS}`}>
                    {t(machine.online ? 'modelCatalog.machineStatus.online' : 'modelCatalog.machineStatus.offline')}
                </span>
            </div>
            {query.isLoading ? (
                <div className={`mt-1 text-sm ${HINT_CLASS}`}>{t('modelCatalog.calls.loading')}</div>
            ) : query.error ? (
                <div role="alert" className={`mt-1 text-sm ${ERROR_CLASS}`}>{t('modelCatalog.calls.loadError')}</div>
            ) : calls.length === 0 ? (
                <div className={`mt-1 text-sm ${HINT_CLASS}`}>{t('modelCatalog.calls.empty')}</div>
            ) : (
                <ul className="mt-1 divide-y divide-[var(--app-divider)]">
                    {calls.map((call, index) => (
                        <CallRow
                            key={`${index}:${call.at}`}
                            call={call}
                            // A gateway the catalog no longer has is still named, by its id.
                            gatewayName={props.sources.find((source) => source.id === call.gateway)?.name ?? call.gateway}
                            // A machine the hub's list no longer has is still named, by its id.
                            providerName={props.machines.find((machine) => machine.machineId === call.provider)?.name ?? call.provider ?? ''}
                        />
                    ))}
                </ul>
            )}
        </div>
    )
}

/**
 * "Recent calls" of the settings page: per machine the calls that went
 * through the hub's entry, and how long the hub keeps them. Asks again by
 * itself every 15 s while the page is open, and on request.
 */
export function ModelCatalogCalls(props: {
    api: ApiClient | null
    machines: readonly ModelCatalogMachineStatus[]
    sources: readonly ModelCatalogSourceView[]
}) {
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const fetching = useIsFetching({ queryKey: ['model-catalog-calls'] }) > 0
    // The hub keeps one record for every machine, so the answer for the first machine says how
    // long, and carries the hub-wide counts of the calls it did not keep a row for. It is the same
    // query that machine's own block runs: no request more.
    const hubRecord = useModelCatalogCalls(props.api, props.machines[0]?.machineId ?? '', { enabled: props.machines.length > 0 }).data ?? null
    const retainedDays = hubRecord?.retainedDays ?? null
    // A hub from before it counted these leaves the two out, and the page says nothing of them.
    const refusedWithoutToken = hubRecord?.refusedWithoutToken
    const rateLimited = hubRecord?.rateLimited
    return (
        <section aria-label={t('modelCatalog.calls.section')}>
            <div className="mb-2 flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                    <h2 className="text-base font-semibold text-[var(--app-fg)]">{t('modelCatalog.calls.section')}</h2>
                    {retainedDays !== null ? (
                        <div className={`mt-0.5 text-xs leading-snug ${HINT_CLASS}`}>{t('modelCatalog.calls.retained', { days: retainedDays })}</div>
                    ) : null}
                </div>
                <button
                    type="button"
                    disabled={fetching || props.machines.length === 0}
                    onClick={() => void queryClient.invalidateQueries({ queryKey: ['model-catalog-calls'] })}
                    className={REFRESH_BUTTON_CLASS}
                >
                    {fetching ? t('modelCatalog.calls.refreshing') : t('modelCatalog.calls.refresh')}
                </button>
            </div>
            <div className={`mb-2 text-xs leading-snug ${HINT_CLASS}`}>{t('modelCatalog.calls.description')}</div>
            {/* What the entry turned away without a row: for the whole hub, in all and in the last hour. Said also when it is nothing. */}
            {refusedWithoutToken || rateLimited ? (
                <div data-testid="model-calls-blocked" className={`mb-2 text-xs leading-snug ${HINT_CLASS}`}>
                    {t('modelCatalog.calls.blocked', {
                        refused: refusedWithoutToken?.total ?? 0,
                        limited: rateLimited?.total ?? 0,
                        refusedHour: refusedWithoutToken?.lastHour ?? 0,
                        limitedHour: rateLimited?.lastHour ?? 0,
                    })}
                </div>
            ) : null}
            <div className="divide-y divide-[var(--app-divider)] overflow-hidden rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] shadow-sm">
                {props.machines.length === 0 ? (
                    <div className={`px-3 py-3 text-sm ${HINT_CLASS}`}>{t('modelCatalog.machine.none')}</div>
                ) : props.machines.map((machine) => (
                    <MachineCalls key={machine.machineId} api={props.api} machine={machine} sources={props.sources} machines={props.machines} />
                ))}
            </div>
        </section>
    )
}
