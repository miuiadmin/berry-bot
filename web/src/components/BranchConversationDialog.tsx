import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { BranchConversationRequest } from '@berry/protocol/apiTypes'
import { apiErrorMessage, type ApiClient } from '@/api/client'
import { getClaudeLaunchModelOptions } from '@/components/AssistantChat/modelOptions'
import type { ModelSelectorOption } from '@/components/NewSession/ModelSelector'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { SelectControl } from '@/components/ui/select-control'
import { useClaudeModels } from '@/hooks/queries/useClaudeModels'
import { formatModelUnavailableReason, modelSwitchRefusalMessage } from '@/lib/modelCatalogLabels'
import { randomId } from '@/lib/randomId'
import { useTranslation } from '@/lib/use-translation'

/**
 * The `model` a branch request carries for the row that is chosen. Nothing for
 * "the default", whichever way it is said: the dialog's own first row (empty),
 * the new-session form's word for it (`auto`), the hub's own row (`default`).
 * The hub knows no model called `auto` and refuses a branch that asks for one.
 */
export function branchRequestModel(chosen: string): string | undefined {
    const value = chosen.trim()
    return value === '' || value === 'auto' || value === 'default' ? undefined : value
}

export function BranchConversationDialog(props: {
    api: ApiClient
    machineId: string
    sourceAgent: string
    messageLocalId?: string
    messageId?: string
    onClose: () => void
    onSubmit: (options: BranchConversationRequest) => Promise<void>
}) {
    const { t } = useTranslation()
    const [agent, setAgent] = useState<'claude' | 'codex'>(props.sourceAgent === 'codex' ? 'codex' : 'claude')
    const [model, setModel] = useState('')
    const [boundary, setBoundary] = useState<'before' | 'after'>('before')
    const [workspace, setWorkspace] = useState<'current' | 'worktree'>('current')
    const [instruction, setInstruction] = useState('')
    const [pending, setPending] = useState(false)
    const [error, setError] = useState<string | null>(null)
    // Keep both payload and identity after an uncertain HTTP result. Edits mint a
    // new identity; submitting unchanged options recovers the same server child.
    const [attempt, setAttempt] = useState<{ fingerprint: string; requestId: string } | null>(null)
    // The same list the new-session form and the conversation's picker read: the
    // hub's rows, grouped by gateway, with the ones out of reach marked so.
    const claudeModels = useClaudeModels({ api: props.api, machineId: props.machineId, enabled: agent === 'claude' })
    // The rows are built as the new-session form builds them, minus that form's own "Default" row (`auto`): the
    // dialog has its own first row for the default, in the page's language.
    const claudeOptions = useMemo(() => getClaudeLaunchModelOptions(
        claudeModels.availableModels,
        '',
        t('newSession.claudeModel.notListed'),
        t('misc.otherModels'),
        {
            catalogRevision: claudeModels.catalogRevision,
            formatUnavailableReason: (reason) => formatModelUnavailableReason(t, reason),
        }
    ).filter((option) => branchRequestModel(option.value) !== undefined), [claudeModels.availableModels, claudeModels.catalogRevision, t])
    const codexModels = useQuery({
        queryKey: ['branch-models', props.machineId, 'codex'],
        queryFn: async ({ signal }) => {
            // The request is dropped with the query (a switch of harness, the dialog closing).
            const result = await props.api.getMachineCodexModels(props.machineId, { signal })
            if (!result.success) throw new Error(result.error ?? t('branch.modelsError'))
            return (result.models ?? []).map(item => ({ value: item.id, label: item.displayName }))
        },
        enabled: agent === 'codex',
        retry: false,
        staleTime: 30_000
    })
    const options: readonly ModelSelectorOption[] = agent === 'claude' ? claudeOptions : (codexModels.data ?? [])
    const modelsError = agent === 'claude' ? claudeModels.error : codexModels.error
    const modelsFetching = agent === 'claude' ? claudeModels.isFetching : codexModels.isFetching
    // A row that went out of reach (or was removed) after it was picked is no
    // longer a choice: the branch would be created on the harness default.
    const chosenModel = model && options.some((option) => option.value === model && !option.disabled) ? model : ''
    const requestedModel = branchRequestModel(chosenModel)
    // Bucket by group without Object.groupBy (Safari < 17.4), as the new-session form does.
    const groupedOptions = options.reduce<Record<string, ModelSelectorOption[]>>((groups, option) => {
        const group = option.group ?? ''
        ;(groups[group] ??= []).push(option)
        return groups
    }, {})
    const renderOption = (option: ModelSelectorOption) => (
        <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.disabled && option.disabledReason ? `${option.label} (${option.disabledReason})` : option.label}
        </option>
    )
    const submit = async () => {
        const request = { agent, model: requestedModel, boundary, workspace,
            messageLocalId: props.messageLocalId, messageId: props.messageId, instruction: instruction.trim() }
        const fingerprint = JSON.stringify(request)
        const requestId = attempt?.fingerprint === fingerprint ? attempt.requestId : randomId()
        setAttempt({ fingerprint, requestId })
        setPending(true)
        setError(null)
        try { await props.onSubmit({ ...request, requestId }) }
        // A refusal of the model is said in the page's words; anything else is the hub's sentence, never the HTTP status line.
        catch (err) { setError(modelSwitchRefusalMessage(t, err) ?? apiErrorMessage(err, t('branch.createFailed'))) }
        finally { setPending(false) }
    }
    const control = 'w-full rounded border border-[var(--app-divider)] bg-[var(--app-bg)] p-2 text-sm'
    return <Dialog open onOpenChange={open => { if (!open && !pending) props.onClose() }}>
        <DialogContent closeButtonClassName={pending ? 'hidden' : undefined} className="max-w-lg max-h-[90dvh] overflow-y-auto">
            <DialogHeader>
                <DialogTitle>{t('branch.title')}</DialogTitle>
                <DialogDescription>{t('branch.description')}</DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-3">
                {props.messageLocalId || props.messageId ? <label className="text-sm">{t('branch.boundary')}
                    <SelectControl aria-label={t('branch.boundary')} className={control} value={boundary} disabled={pending}
                        onChange={event => setBoundary(event.target.value as 'before' | 'after')}>
                        <option value="before">{t('branch.before')}</option>
                        <option value="after">{t('branch.after')}</option>
                    </SelectControl>
                </label> : <p className="text-sm">{t('branch.current')}</p>}
                <label className="text-sm">Harness
                    <SelectControl aria-label="Harness" className={control} value={agent} disabled={pending}
                        onChange={event => { setAgent(event.target.value as 'claude' | 'codex'); setModel('') }}>
                        <option value="claude">Claude Code</option><option value="codex">Codex</option>
                    </SelectControl>
                </label>
                <label className="text-sm">{t('newSession.model')}
                    <SelectControl aria-label={t('newSession.model')} className={control} value={chosenModel} disabled={pending || modelsFetching}
                        onChange={event => setModel(event.target.value)}>
                        <option value="">{t('branch.defaultModel')}</option>
                        {Object.entries(groupedOptions).map(([group, grouped]) => group ? (
                            <optgroup key={group} label={group}>
                                {grouped.map(renderOption)}
                            </optgroup>
                        ) : grouped.map(renderOption))}
                    </SelectControl>
                </label>
                {modelsError ? <p role="status" className="text-sm text-[var(--app-hint)]">{apiErrorMessage(modelsError, t('branch.modelsError'))}</p> : null}
                <label className="text-sm">{t('branch.workspace')}
                    <SelectControl aria-label={t('branch.workspace')} className={control} value={workspace} disabled={pending}
                        onChange={event => setWorkspace(event.target.value as 'current' | 'worktree')}>
                        <option value="current">{t('branch.currentWorkspace')}</option>
                        <option value="worktree">{t('branch.worktree')}</option>
                    </SelectControl>
                </label>
                <p className="text-xs text-[var(--app-hint)]">{t('branch.filesNotice')}</p>
                <label className="text-sm">{t('branch.instruction')}
                    <textarea aria-label={t('branch.instruction')} className={control} rows={4} value={instruction} maxLength={16000}
                        disabled={pending} onChange={event => setInstruction(event.target.value)} />
                </label>
                {error ? <div role="alert" className="text-sm text-red-600">
                    <p>{error}</p><p>{t('branch.retryNotice')}</p>
                </div> : null}
                <div className="flex justify-end gap-2">
                    <Button variant="secondary" disabled={pending} onClick={props.onClose}>{t('button.cancel')}</Button>
                    <Button disabled={pending || !instruction.trim()} onClick={() => void submit()}>
                        {t(pending ? 'message.fork.confirming' : 'branch.create')}
                    </Button>
                </div>
            </div>
        </DialogContent>
    </Dialog>
}
