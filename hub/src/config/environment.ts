export type HubEnvironment = Readonly<Record<string, string | undefined>>

/** Read a hub setting from the process environment. */
export function readHubEnv(name: string, env: HubEnvironment = process.env): string | undefined {
    return env[name]
}
