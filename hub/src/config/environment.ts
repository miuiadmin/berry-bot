export type HubEnvironment = Readonly<Record<string, string | undefined>>

/** Read legacy configuration without copying secrets into the process or child environments. */
export function readHubEnv(name: string, env: HubEnvironment = process.env): string | undefined {
    return env[name] ?? (name.startsWith('BERRY_') ? env[`HAPI_${name.slice(6)}`] : undefined)
}
