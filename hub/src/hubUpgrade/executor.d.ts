export type HubUpgradeRunMode = 'idle' | 'forced'
export interface HubUpgradePlan {
    targetVersion: string
    currentVersion: string
    mode: HubUpgradeRunMode
    dataDir: string
    databasePath?: string
    assetPath: string
    sha256: string
    binaryPath: string
    serviceName: string
    healthUrl: string
    gateFile: string | null
    publicBaseUrl: string
    startedAt: number
}
export interface HubUpgradeReceipt {
    phase: 'done' | 'failed' | 'rolled_back'
    mode: HubUpgradeRunMode
    targetVersion: string
    currentVersion: string
    startedAt: number
    finishedAt: number
    pid: number
    message: string
    gate: { opened: boolean; closed: boolean; verified: boolean }
    backups: { settings?: string; database?: string }
    previousBinary?: string
}
export interface ExecutorDeps {
    run?: (command: string, args: string[]) => Promise<{ code: number; output: string }>
    fetch?: typeof fetch
    log?: (message: string) => void
    sleep?: (ms: number) => Promise<void>
    now?: () => number
}
export declare class ExecutorFailure extends Error {
    rollback: boolean
}
export declare function executeHubUpgrade(plan: HubUpgradePlan, deps?: ExecutorDeps): Promise<HubUpgradeReceipt>
export declare function runHubUpgradeExec(argv: string[]): Promise<number>
