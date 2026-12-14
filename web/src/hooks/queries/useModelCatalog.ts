import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import type {
    ModelCatalogStatusResponse,
    UpdateModelCatalogModelRequest,
    UpdateModelCatalogSourceRequest,
} from '@berry/protocol/modelCatalog'
import type { ApiClient } from '@/api/client'
import { queryKeys } from '@/lib/query-keys'

/** How often the settings page asks again for a machine's recent calls while it is open. */
export const MODEL_CALLS_POLL_MS = 15_000

/**
 * The hub's record of one machine's recent calls, for the settings page. Asks
 * again every 15 s while the page is open in the foreground, so that a call
 * made from a session shows up without a reload.
 */
export function useModelCatalogCalls(
    api: ApiClient | null,
    machineId: string,
    options?: { enabled?: boolean }
) {
    return useQuery({
        queryKey: queryKeys.modelCatalogCalls(machineId),
        queryFn: async ({ signal }) => {
            if (!api) throw new Error('API unavailable')
            return await api.getModelCatalogCalls(machineId, { signal })
        },
        enabled: Boolean(api) && (options?.enabled ?? true),
        retry: false,
        refetchInterval: MODEL_CALLS_POLL_MS,
    })
}

/**
 * Loads the hub's shared model catalog and machine status. Polls every 5 s by
 * default while mounted so machine collection and reachability changes appear
 * without a manual reload.
 */
export function useModelCatalog(
    api: ApiClient | null,
    options?: {
        enabled?: boolean
        refetchInterval?: number | false
    }
) {
    const enabled = Boolean(api) && (options?.enabled ?? true)
    return useQuery({
        queryKey: queryKeys.modelCatalog,
        queryFn: async ({ signal }) => {
            if (!api) throw new Error('API unavailable')
            return await api.getModelCatalog({ signal })
        },
        enabled,
        retry: false,
        refetchInterval: options?.refetchInterval !== undefined ? options.refetchInterval : 5_000,
    })
}

/**
 * Refreshes every cached machine and session model picker query after a
 * catalog change (ticking models, editing a gateway, discovering, re-probing,
 * or disabling): the hub answers those lists from the catalog.
 */
export function invalidateModelCatalogPickerQueries(queryClient: QueryClient): void {
    void queryClient.invalidateQueries({ queryKey: ['machine-claude-models'] })
    void queryClient.invalidateQueries({ queryKey: ['machine-dsh-models'] })
    void queryClient.invalidateQueries({ queryKey: ['session-dsh-models'] })
}

/** Every catalog write answers with the whole status; it becomes what the page shows. */
function takeCatalogResponse(queryClient: QueryClient, response: ModelCatalogStatusResponse): void {
    queryClient.setQueryData(queryKeys.modelCatalog, response)
    invalidateModelCatalogPickerQueries(queryClient)
}

export type SetModelCatalogShownArgs = { ids: string[]; shown: boolean }

/**
 * The writes the catalog pages make. Each one keeps the cached status in step
 * with the hub's answer and refreshes the model pickers; ticking is optimistic
 * so the checkbox follows the click at once, and rolled back when the hub refuses.
 */
export function useModelCatalogMutations(api: ApiClient | null) {
    const queryClient = useQueryClient()

    const setShown = useMutation({
        mutationFn: async (args: SetModelCatalogShownArgs) => {
            if (!api) throw new Error('API unavailable')
            return await api.setModelCatalogModelsShown(args)
        },
        onMutate: async (args) => {
            await queryClient.cancelQueries({ queryKey: queryKeys.modelCatalog })
            const previous = queryClient.getQueryData<ModelCatalogStatusResponse>(queryKeys.modelCatalog)
            if (previous?.catalog) {
                const ids = new Set(args.ids)
                queryClient.setQueryData<ModelCatalogStatusResponse>(queryKeys.modelCatalog, {
                    ...previous,
                    catalog: {
                        ...previous.catalog,
                        models: previous.catalog.models.map((model) => (
                            ids.has(model.id) ? { ...model, shownInPicker: args.shown } : model
                        )),
                    },
                })
            }
            return { previous }
        },
        onSuccess: (response) => takeCatalogResponse(queryClient, response),
        onError: (_error, _args, context) => {
            if (context?.previous) {
                queryClient.setQueryData(queryKeys.modelCatalog, context.previous)
            }
        },
    })

    const updateSource = useMutation({
        mutationFn: async (args: { sourceId: string; patch: UpdateModelCatalogSourceRequest }) => {
            if (!api) throw new Error('API unavailable')
            return await api.updateModelCatalogSource(args.sourceId, args.patch)
        },
        onSuccess: (response) => takeCatalogResponse(queryClient, response),
    })

    const updateModel = useMutation({
        mutationFn: async (args: { modelId: string; patch: UpdateModelCatalogModelRequest }) => {
            if (!api) throw new Error('API unavailable')
            return await api.updateModelCatalogModel(args.modelId, args.patch)
        },
        onSuccess: (response) => takeCatalogResponse(queryClient, response),
    })

    const addModel = useMutation({
        mutationFn: async (args: { sourceId: string; model: string }) => {
            if (!api) throw new Error('API unavailable')
            return await api.addModelCatalogModel(args)
        },
        onSuccess: (response) => takeCatalogResponse(queryClient, response),
    })

    const discover = useMutation({
        mutationFn: async (sourceId: string) => {
            if (!api) throw new Error('API unavailable')
            return await api.discoverModelCatalogSource(sourceId)
        },
        onSuccess: (response) => takeCatalogResponse(queryClient, response),
    })

    const recollect = useMutation({
        mutationFn: async (machineId: string) => {
            if (!api) throw new Error('API unavailable')
            return await api.recollectModelCatalogMachine(machineId)
        },
        onSuccess: (response) => takeCatalogResponse(queryClient, response),
    })

    const probe = useMutation({
        mutationFn: async (machineId: string) => {
            if (!api) throw new Error('API unavailable')
            return await api.probeModelCatalogMachine(machineId)
        },
        onSuccess: (response) => takeCatalogResponse(queryClient, response),
    })

    const setSourceAddress = useMutation({
        mutationFn: async (args: { sourceId: string; baseUrl: string }) => {
            if (!api) throw new Error('API unavailable')
            return await api.setModelCatalogSourceAddress(args.sourceId, args.baseUrl)
        },
        onSuccess: (response) => takeCatalogResponse(queryClient, response),
    })

    const deleteSource = useMutation({
        mutationFn: async (sourceId: string) => {
            if (!api) throw new Error('API unavailable')
            return await api.deleteModelCatalogSource(sourceId)
        },
        onSuccess: (response) => takeCatalogResponse(queryClient, response),
    })

    const deleteModel = useMutation({
        mutationFn: async (modelId: string) => {
            if (!api) throw new Error('API unavailable')
            return await api.deleteModelCatalogModel(modelId)
        },
        onSuccess: (response) => takeCatalogResponse(queryClient, response),
    })

    const removeMachine = useMutation({
        mutationFn: async (machineId: string) => {
            if (!api) throw new Error('API unavailable')
            return await api.deleteModelCatalogMachine(machineId)
        },
        onSuccess: (response) => takeCatalogResponse(queryClient, response),
    })

    const acknowledgeUnreadable = useMutation({
        mutationFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.acknowledgeModelCatalogUnreadable()
        },
        onSuccess: (response) => takeCatalogResponse(queryClient, response),
    })

    const disable = useMutation({
        mutationFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.deleteModelCatalog()
        },
        onSuccess: (response) => takeCatalogResponse(queryClient, response),
    })

    // Reads every machine that is online again: the list is what they have now.
    const recollectAll = useMutation({
        mutationFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.recollectModelCatalog()
        },
        onSuccess: (response) => takeCatalogResponse(queryClient, response),
    })

    return { setShown, updateSource, setSourceAddress, updateModel, addModel, discover, recollect, probe, deleteSource, deleteModel, removeMachine, acknowledgeUnreadable, disable, recollectAll }
}
