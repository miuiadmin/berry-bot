import { configuration } from '@/configuration';

/**
 * Canonical env var name exported into the wrapped agent / CLI child process so
 * it can self-target its own hub session (REST, shell helpers) without listing
 * `/api/sessions`. See tiann/hapi#1119.
 */
export const BERRY_SESSION_ID_ENV = 'BERRY_SESSION_ID';

/**
 * Publish the hub session id into `process.env` so every downstream agent spawn
 * inherits it. Berry Bot runs one hub session per CLI process (the runner forks a
 * fresh `berry-bot` child per session, and local invocations are 1:1), and every
 * flavor's agent spawn derives its child env from `process.env` — so setting it
 * here covers claude / codex / copilot / cursor / gemini / opencode / kimi / grok / pi at
 * once, including future flavors, without touching each launcher.
 *
 * Prefer the MCP `display_image` tool for inline media when it is available;
 * `BERRY_SESSION_ID` is the deterministic fallback for hub REST and shell tooling.
 * To discover / read / message another session, prefer MCP `list_peers` /
 * `inspect_peer` / `ping_peer` (or `berry-bot ping-peer --list` / `inspect-peer` /
 * `ping-peer`). To spawn a new peer with work, prefer MCP `spawn_peer` or
 * `berry-bot spawn-peer` - do not reinvent JWT+curl or stuff `message` into machine spawn.
 *
 * For lazy Codex sessions the id must only be exported after the hub row is
 * materialized — exporting the provisional id early makes GET /api/sessions/:id
 * fail until materialize completes.
 */
export function exportBerrySessionEnv(sessionId: string): void {
    if (!sessionId) {
        return;
    }
    process.env[BERRY_SESSION_ID_ENV] = sessionId;
}

/**
 * Env var name exported into the wrapped agent when its session is a bot's
 * home chat. Shell helpers (`berry-bot item`, `berry-bot task`, `berry-bot spawn-peer
 * --receipt hub`) read it to know they act for the bot without `--bot`.
 * The hub decides bot-ness per session (`botId` on the bootstrap row); a
 * worker opened from the bot's own shell must not inherit the marker, so an
 * ordinary session clears whatever it inherited.
 */
export const BERRY_BOT_ID_ENV = 'BERRY_BOT_ID';

/** Optional display name of the bot, for text addressed to workers. */
export const BERRY_BOT_NAME_ENV = 'BERRY_BOT_NAME';

export function exportBerryBotEnv(bot: { id: string; name?: string | null } | null | undefined): void {
    const id = (bot?.id ?? '').trim();
    if (!id) {
        delete process.env[BERRY_BOT_ID_ENV];
        delete process.env[BERRY_BOT_NAME_ENV];
        return;
    }
    process.env[BERRY_BOT_ID_ENV] = id;
    const name = (bot?.name ?? '').trim();
    if (name) {
        process.env[BERRY_BOT_NAME_ENV] = name;
    } else {
        delete process.env[BERRY_BOT_NAME_ENV];
    }
}

/**
 * Mirror an explicit hub URL into `process.env` so child shells that spawn a
 * fresh `berry-bot` hit the same non-default hub the session CLI resolved from env
 * or settings. Never export the implicit localhost default (breaks hub
 * auto-start — #1372) and never mirror `CLI_API_TOKEN` into the agent
 * environment (settings/prompt-backed secrets must stay out of wrapped agents;
 * a fresh `berry-bot` re-reads settings, and env-backed tokens already inherit).
 *
 * Prefer MCP `list_peers` when available - it uses in-process credentials.
 * See tiann/hapi#1371.
 */
export type ExportBerryHubAuthEnvOptions = {
    /** When true, mirror `configuration.apiUrl` into `BERRY_API_URL`. */
    exportApiUrl?: boolean
}

export function exportBerryHubAuthEnv(options: ExportBerryHubAuthEnvOptions = {}): void {
    if (!options.exportApiUrl) {
        return;
    }
    const apiUrl = configuration.apiUrl?.trim();
    if (apiUrl) {
        process.env.BERRY_API_URL = apiUrl;
    }
}
