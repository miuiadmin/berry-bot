import type { ModelCatalogAgent } from '@berry/protocol/modelCatalog'
import type { ApiClient } from '@/api/client'
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog'
import { ModelCatalogList } from '@/components/settings/ModelCatalogList'
import { useModelCatalog, useModelCatalogMutations } from '@/hooks/queries/useModelCatalog'
import { apiErrorMessage } from '@/api/client'
import { catalogLoadErrorMessage } from '@/lib/modelCatalogLabels'
import { useTranslation } from '@/lib/use-translation'

export type ModelCatalogDialogProps = {
    open: boolean
    onOpenChange: (open: boolean) => void
    api: ApiClient | null
    agent: ModelCatalogAgent
    machineId?: string | null
}

/**
 * In-conversation tick list opened from the "Show more models…" row in the
 * model picker. Ticking a model updates the catalog and refreshes the picker
 * queries, so the model can be switched to without leaving the conversation.
 */
export function ModelCatalogDialog(props: ModelCatalogDialogProps) {
    const { t } = useTranslation()
    const query = useModelCatalog(props.api, {
        enabled: props.open,
        refetchInterval: false,
    })
    const { setShown } = useModelCatalogMutations(props.api)

    const catalog = query.data?.catalog ?? null
    const machines = query.data?.machines ?? []
    const working = setShown.isPending

    return (
        <Dialog open={props.open} onOpenChange={props.onOpenChange}>
            <DialogContent className="flex max-h-[85vh] max-w-xl flex-col gap-3">
                <DialogHeader>
                    <DialogTitle>{t('modelCatalog.dialogTitle')}</DialogTitle>
                    <DialogDescription>{t('modelCatalog.dialogDescription')}</DialogDescription>
                </DialogHeader>

                {setShown.isError ? (
                    <div role="alert" className="text-xs text-red-600 dark:text-red-400">
                        {apiErrorMessage(setShown.error, t('modelCatalog.saveError'))}
                    </div>
                ) : null}

                <div className="berry-hide-scrollbar min-h-0 flex-1 overflow-y-auto pr-0.5">
                    {query.isLoading ? (
                        <div className="py-6 text-center text-sm text-[var(--app-hint)]">
                            {t('modelCatalog.loading')}
                        </div>
                    ) : query.error ? (
                        <div role="alert" className="py-4 text-center text-sm text-red-600 dark:text-red-400">
                            {catalogLoadErrorMessage(t, query.error)}
                        </div>
                    ) : !catalog ? (
                        <div className="py-6 text-center text-sm text-[var(--app-hint)]">
                            {t('modelCatalog.noCatalog')}
                        </div>
                    ) : (
                        <ModelCatalogList
                            sources={catalog.sources}
                            models={catalog.models}
                            machines={machines}
                            agentFilter={props.agent}
                            preferredMachineId={props.machineId}
                            compact
                            disabled={working}
                            onToggleModel={(modelId, shown) => setShown.mutate({ ids: [modelId], shown })}
                            onToggleMany={(ids, shown) => setShown.mutate({ ids, shown })}
                        />
                    )}
                </div>
            </DialogContent>
        </Dialog>
    )
}
