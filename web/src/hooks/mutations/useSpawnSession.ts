import { useLayoutEffect, useMemo, useReducer, useRef } from 'react'
import { forgetSpawn, pendingSpawn, resolveSpawn, savedSpawns, spawnPrefix, type PendingSpawn } from '@/api/spawnRecovery'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { AgentFlavor, CodexCollaborationMode, CopilotAgentMode, PermissionMode } from '@berry/protocol'
import type { ApiClient } from '@/api/client'
import type { SpawnResponse } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'
import { randomId } from '@/lib/randomId'

type SpawnInput = {
    machineId: string
    directory: string
    agent?: AgentFlavor
    model?: string
    effort?: string
    modelReasoningEffort?: string
    yolo?: boolean
    permissionMode?: PermissionMode
    sessionType?: 'simple' | 'worktree'
    worktreeName?: string
    serviceTier?: 'fast' | 'standard'
    collaborationMode?: CodexCollaborationMode
    copilotAgentMode?: CopilotAgentMode
    startingMode?: 'remote' | 'pty'
    requestId?: string
}

type Operation = { scope: string | null; intent: PendingSpawn; input?: SpawnInput }

export function useSpawnSession(api: ApiClient | null, shareTransferId?: string) {
    const queryClient = useQueryClient()
    const scope = api?.getOperationScope() ?? null
    const active = useRef<ApiClient | null>(null)
    useLayoutEffect(() => {
        active.current = api
        return () => { active.current = null }
    }, [api, scope])
    const [revision, refresh] = useReducer((n: number) => n + 1, 0)
    useLayoutEffect(() => {
        if (!scope) return
        const onStorage = (event: StorageEvent) => {
            if (!event.key || event.key.startsWith(spawnPrefix(scope))) refresh()
        }
        window.addEventListener('storage', onStorage)
        return () => window.removeEventListener('storage', onStorage)
    }, [scope])

    const mutation = useMutation({
        retry: false,
        networkMode: 'always',
        mutationFn: async ({ input, intent, scope: originalScope }: Operation): Promise<SpawnResponse> => {
            if (!api || !scope || scope !== originalScope) throw new Error('API unavailable')
            const post = input ? () => api.spawnSession(
                input.machineId,
                input.directory,
                input.agent,
                input.model,
                input.modelReasoningEffort,
                input.yolo,
                input.sessionType,
                input.worktreeName,
                input.effort,
                input.permissionMode,
                input.serviceTier,
                input.collaborationMode,
                input.copilotAgentMode,
                input.startingMode,
                intent.requestId
            ) : undefined
            return resolveSpawn(api, scope, intent, () => active.current === api, post)
        },
        onSuccess: () => {
            void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
        },
    })

    const journal = useMemo(() => {
        try {
            const records = scope ? savedSpawns(scope) : []
            const current = scope ? pendingSpawn(scope, shareTransferId, records) : null
            return {
                pendingSpawn: current,
                otherSpawns: records.filter(item => item.requestId !== current?.requestId),
                storageError: false
            }
        } catch {
            return { pendingSpawn: null, otherSpawns: [], storageError: true }
        }
    }, [scope, shareTransferId, revision, mutation.status, mutation.submittedAt])

    return {
        spawnSession: (input: SpawnInput) => mutation.mutateAsync({
            scope, input, intent: { shareTransferId, machineId: input.machineId, requestId: input.requestId ?? randomId() }
        }),
        ...journal,
        checkSpawn: (intent: PendingSpawn) => mutation.mutateAsync({ scope, intent }),
        startNewIntent: (intent: PendingSpawn) => {
            if (!scope || api?.getOperationScope() !== scope || mutation.isPending) return
            forgetSpawn(scope, intent)
            mutation.reset()
            refresh()
        },
        isPending: mutation.isPending,
        error: mutation.error instanceof Error ? mutation.error.message : mutation.error ? 'Failed to spawn session' : null,
    }
}
