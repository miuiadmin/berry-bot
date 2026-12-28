import { useEffect, useMemo, useRef, useState } from 'react'
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { Machine } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'
import { useTranslation } from '@/lib/use-translation'
import { upgradeFailureKey } from '@/routes/settings/agentUpdate'

const VERIFY_AFTER = 4 * 60_000
const POLL_DELAYS = [3000, 5000, 10000, 20000, 30000, 45000, 60000, 60000]

function liveUpgrade(machine: Machine) {
    const state = machine.runnerState
    const progress = state?.upgrade
    if (!machine.active || state?.status !== 'running' || !progress || !state.pid || state.pid !== progress.pid) return
    return progress
}

function generation(machine: Machine) {
    return `${machine.metadata?.runnerBuild ?? machine.metadata?.happyCliVersion}:${machine.runnerState?.pid}:${machine.runnerState?.startedAt}`
}

type Attempt = {
    generation: string
    startedAt: number
    fromVersion?: string
    targetVersion?: string
    priorFailureAt?: number
    stage: 'checking' | 'sending' | 'pending' | 'checked' | 'available' | 'error'
    error?: ReturnType<typeof upgradeFailureKey> | 'settings.machines.ota.indexError'
}

// Only read the device list. Neither a timeout nor a visibility change resends an install.
function useUpgradeRefresh(startedAt: number | undefined) {
    const client = useQueryClient()
    const [, tick] = useState(0)
    useEffect(() => {
        if (startedAt === undefined) return
        const remaining = Math.min(VERIFY_AFTER, startedAt + VERIFY_AFTER - Date.now())
        if (remaining <= 0) return
        let timer: number
        let index = 0
        const stop = () => {
            window.clearTimeout(timer)
            document.removeEventListener('visibilitychange', visibility)
        }
        const refresh = () => {
            if (document.hidden) return
            void client.invalidateQueries({ queryKey: queryKeys.machines, exact: true }, { cancelRefetch: false })
            schedule()
        }
        const schedule = () => {
            if (index < POLL_DELAYS.length) timer = window.setTimeout(refresh, POLL_DELAYS[index++])
            else stop()
        }
        function visibility() {
            window.clearTimeout(timer)
            if (!document.hidden) refresh()
        }
        const deadline = window.setTimeout(() => {
            stop()
            tick(value => value + 1)
        }, remaining)
        document.addEventListener('visibilitychange', visibility)
        if (!document.hidden) schedule()
        return () => { stop(); window.clearTimeout(deadline) }
    }, [client, startedAt])
}

export function useAgentUpgrade(api: ApiClient | null, machine: Machine) {
    const client = useQueryClient()
    const { t } = useTranslation()
    // Both entry points use the same synchronous per-device lock, even before React repaints.
    const key = ['agent-upgrade', machine.namespace, machine.id] as const
    const { data: attempt } = useQuery<Attempt | null>({ queryKey: key, queryFn: skipToken })
    const [submitting, setSubmitting] = useState<Attempt>()
    const current = generation(machine)
    const latest = useRef(machine)
    latest.current = machine
    const reported = liveUpgrade(machine)
    const local = submitting?.generation === current ? submitting : attempt
    const own = local?.generation === current ? local : undefined
    const progress = reported?.phase === 'failed' && own?.priorFailureAt === reported.updatedAt ? undefined : reported
    const version = machine.metadata?.happyCliVersion
    // Hub runner builds are named by their build label (commit hash); the
    // display version is the semantic one. Match upgrade state with the build.
    const buildVersion = machine.metadata?.runnerBuild ?? machine.metadata?.happyCliVersion
    const [expected, setExpected] = useState<string>()
    useEffect(() => {
        if (progress && progress.phase !== 'failed' && progress.targetVersion !== buildVersion) {
            setExpected(progress.targetVersion)
        }
    }, [progress, buildVersion])
    const running = machine.active && (!machine.runnerState || machine.runnerState.status === 'running')
        && buildVersion && (expected === buildVersion || (local?.stage === 'pending' && local.targetVersion === buildVersion && local.fromVersion !== buildVersion))
    const phase = progress?.phase
    const active = phase === 'checking' || phase === 'installing' || phase === 'switching' || phase === 'waiting_idle'
    const pending = own?.stage === 'sending' || own?.stage === 'checking' || own?.stage === 'pending'
    const unknown = phase === 'unknown' || (!progress && own?.error === 'settings.machines.ota.unknown')
    const updatedAt = active || unknown ? progress?.updatedAt ?? own?.startedAt : !progress && pending ? own.startedAt : undefined
    // A device clock ahead of this browser must not keep an unchanged snapshot fresh forever.
    const observedAt = useMemo(() => updatedAt === undefined ? undefined : Math.min(updatedAt, Date.now()), [updatedAt])
    useUpgradeRefresh(observedAt)
    const stale = observedAt !== undefined && Date.now() - observedAt >= VERIFY_AFTER && phase !== 'waiting_idle'
    const verify = stale || unknown || phase === 'manual'
    const blocked = verify || active || (!progress && pending)
    const error = phase === 'failed' || (!progress && own?.stage === 'error' && !unknown)
    function feedback() {
        if (stale || unknown) return t('settings.machines.ota.unknown')
        if (phase === 'waiting_idle') return t('settings.machines.ota.waitingIdle')
        if (phase === 'failed') return t(own?.error ?? 'settings.machines.upgradeRunnerFailed')
        if (phase) return t(`settings.machines.ota.${phase}`)
        if (own?.stage === 'error') return t(own.error ?? 'settings.machines.upgradeRunnerFailed')
        if (own) return t(`settings.machines.ota.${own.stage}`)
        return running && version ? t('settings.machines.ota.running', { version }) : undefined
    }

    async function start(preflight?: () => Promise<'install' | 'checked' | 'available'>, mode: 'idle' | 'forced' = 'idle') {
        const previous = client.getQueryData<Attempt | null>(key)
        if (!api || blocked || !machine.active || (previous?.generation === current && (
            previous.stage === 'checking' || previous.stage === 'sending'
            || (phase !== 'failed' && (previous.stage === 'pending' || previous.error === 'settings.machines.ota.unknown'))
        ))) return
        const request: Attempt = {
            generation: current, startedAt: Date.now(), fromVersion: buildVersion,
            priorFailureAt: reported?.phase === 'failed' ? reported.updatedAt : undefined,
            stage: preflight ? 'checking' : 'sending',
        }
        client.setQueryData(key, request)
        // A reply from a replaced process must not overwrite the next request.
        const write = (value: Attempt | null) => client.setQueryData<Attempt | null>(key, old =>
            old?.generation === current && old.startedAt === request.startedAt ? value : old)
        setSubmitting(request)
        let sent = false
        try {
            const action = preflight ? await preflight() : 'install'
            // An automatic update may start while checking the public release index.
            const machines = client.getQueryData<{ machines: Machine[] }>(queryKeys.machines)
            const fresh = machines ? machines.machines.find(item => item.id === machine.id) : latest.current
            const auto = fresh && liveUpgrade(fresh)
            if (!fresh?.active || generation(fresh) !== current || (auto && auto.phase !== 'failed')) {
                write(null)
                return
            }
            if (action !== 'install') {
                write({ ...request, stage: action })
                return
            }
            sent = true
            const sending: Attempt = { ...request, stage: 'sending' }
            write(sending)
            setSubmitting(sending)
            const result = await api.upgradeMachineRunner(machine.id, mode === 'forced' ? { mode: 'forced' } : {})
            if (result.status === 'error') throw new Error(result.message)
            const stage = result.status === 'up-to-date' ? 'checked' : result.status === 'check' ? 'available' : 'pending'
            write({ ...request, stage, targetVersion: result.targetVersion })
        } catch (err) {
            write({ ...request, stage: 'error', error: sent ? upgradeFailureKey(err) : 'settings.machines.ota.indexError' })
        } finally {
            setSubmitting(undefined)
            if (sent) void client.invalidateQueries({ queryKey: queryKeys.machines }, { cancelRefetch: false })
        }
    }
    const dismiss = !blocked && !progress ? () => {
        client.setQueryData(key, null)
        setExpected(undefined)
    } : undefined
    return { text: feedback(), error, blocked, verify, start, dismiss }
}
