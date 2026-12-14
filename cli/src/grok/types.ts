import type { PermissionModeOf, Flavors } from '@berry/protocol/types'

export type PermissionMode = PermissionModeOf<typeof Flavors.grok>

export interface GrokMode {
    permissionMode: PermissionMode
    model?: string | null
    effort?: string | null
}
