import type { CommandReceipt, SessionCommand } from '@berry/protocol/commands'

export type CommandScope = { token: string; origin: string | null }
export type CommandOptions = { signal?: AbortSignal; commandId?: string }
export type CommandInput = {
    [K in SessionCommand['kind']]: Pick<Extract<SessionCommand, { kind: K }>, 'kind' | 'payload'>
}[SessionCommand['kind']]

export function validateCommandId(id: string): string {
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(id)) throw new Error('Invalid command ID')
    return id
}

export async function sendCommandId(localId: string): Promise<string> {
    const bytes = new TextEncoder().encode(`send:${localId}`)
    if (!globalThis.crypto?.subtle) {
        const { sha256ForLocalId } = await import('./localIdDigest')
        return sha256ForLocalId(bytes)
    }
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function readReceipt(value: unknown, sessionId: string, commandId: string, kind?: SessionCommand['kind']): Promise<CommandReceipt> {
    const { CommandReceiptSchema } = await import('@berry/protocol/commands')
    const receipt = CommandReceiptSchema.parse(value)
    if (receipt.sessionId !== sessionId || receipt.commandId !== commandId || (kind && receipt.kind !== kind)) {
        throw new Error('Mismatched command receipt')
    }
    return receipt
}

export function legacyCommand(command: CommandInput) {
    switch (command.kind) {
        case 'model':
        case 'send':
            return {
                path: command.kind === 'model' ? 'model' : 'messages',
                method: 'POST', body: JSON.stringify(command.payload)
            }
        case 'cancel':
            return {
                path: `messages/${encodeURIComponent(command.payload.messageId)}${command.payload.automatic ? '?automatic=1' : ''}`,
                method: 'DELETE'
            }
        default:
            return { path: `messages/${encodeURIComponent(command.payload.messageId)}/${command.kind}`, method: 'POST' }
    }
}
