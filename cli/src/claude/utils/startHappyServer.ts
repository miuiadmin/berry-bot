/**
 * Berry Bot MCP server
 * Provides Berry Bot CLI specific tools including chat session title management
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createServer, type IncomingMessage } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AddressInfo } from "node:net";
import { z } from "zod";
import { PeerDeliveryModeSchema, type PeerDeliveryMode } from '@/modules/pingPeer/deliveryMode';
import { logger } from "@/ui/logger";
import { ApiSessionClient } from "@/api/apiSession";
import { randomUUID } from "node:crypto";
import {
    detectDisplayMediaMimeType,
    detectImageMimeType,
    detectVideoMimeType,
    readBoundedRegularFile,
    registerGeneratedImage,
} from "@/modules/common/generatedImages";
import type { InlineMediaSource } from "@/modules/common/inlineMediaSource";
import { DISPLAY_IMAGE_TOOL_DESCRIPTION, DISPLAY_MEDIA_TOOL_DESCRIPTION, DISPLAY_VIDEO_TOOL_DESCRIPTION } from "@/modules/common/displayToolDescriptions";
import { buildChangeTitleToolDescription } from "@/modules/common/titleInstruction";
import { resolveSkill } from "@/modules/common/skills";

import { SESSION_NAME_MAX_LENGTH, toSessionSummaryMetadata } from '@berry/protocol'

import { isPeerToolsDisabled } from "@/modules/common/peerTools";
import {
    INSPECT_PEER_TOOL_DESCRIPTION,
    LIST_PEERS_INCLUDE_INACTIVE_PARAM_DESCRIPTION,
    LIST_PEERS_TOOL_DESCRIPTION,
    PEER_DELIVERY_MODE_DESCRIPTION,
    PEER_WAIT_FOR_REPLY_PARAM_DESCRIPTION,
    PEER_WAKE_PARAM_DESCRIPTION,
    PING_PEER_TOOL_DESCRIPTION,
    SESSION_ID_PREFIX_PARAM_DESCRIPTION,
    SPAWN_PEER_TOOL_DESCRIPTION,
} from '@berry/protocol/sessionCitation'
import { buildGithubPrExternalRef, isSameGithubPrIdentity, parseGithubPrInput } from "@berry/protocol";
import { fetchGithubPrAwarenessEnabled } from "@/api/fetchGithubPrAwareness";
import { upsertSessionExternalRef } from "@/api/upsertSessionExternalRef";
import { CREATABLE_AGENT_FLAVORS } from '@berry/protocol/modes'
import { PermissionModeSchema } from '@berry/protocol/schemas'
import { PingPeerError, formatInspectPeerReport, formatPeerSessionsList, forwardPeerReply, inspectPeer, listPeerSessions, peerListFetchLimit, pingPeer, supportsPeerReply } from "@/modules/pingPeer/pingPeer";
import { applySessionDisplayRename, normalizeSessionDisplayTitle } from "@/agent/sessionDisplayRename";
import {
    SESSION_JOB_TOOL_DESCRIPTION,
    SESSION_JOB_TOOL_NAME,
    handleSessionJobTool,
    sessionJobInputSchema,
    type SessionJobToolArgs,
} from "@/modules/sessionJob/sessionJobMcp";
import {
    SESSION_WAITING_TOOL_DESCRIPTION,
    SESSION_WAITING_TOOL_NAME,
    handleSessionWaitingTool,
    sessionWaitingInputSchema,
    type SessionWaitingToolArgs,
} from "@/modules/sessionWaiting/sessionWaitingMcp";
import { SpawnPeerError, spawnPeer } from "@/modules/spawnPeer/spawnPeer";
import {
    PEER_REPLY_VIA_PARAM_DESCRIPTION,
    resolveReplyVia,
    settlePeerReply,
    type PeerReplyVia
} from "@/modules/bot/replyVia";
import { registerReceipt } from "@/modules/bot/receipts";
import { updateItem } from "@/modules/bot/items";
import {
    BOT_ITEM_TOOL_DESCRIPTION,
    BOT_ITEM_TOOL_NAME,
    botItemInputSchema,
    handleBotItemTool,
    type BotItemToolArgs
} from "@/modules/bot/botItemMcp";
import {
    BOT_TASK_TOOL_DESCRIPTION,
    BOT_TASK_TOOL_NAME,
    botTaskInputSchema,
    handleBotTaskTool,
    type BotTaskToolArgs
} from "@/modules/bot/botTaskMcp";

export type BerryMcpToolName =
    | 'change_title'
    | 'link_pr'
    | 'display_image'
    | 'display_video'
    | 'display_media'
    | 'list_peers'
    | 'ping_peer'
    | 'inspect_peer'
    | 'spawn_peer'
    | 'session_job'
    | 'session_waiting'
    | 'skill_lookup'
    | 'ask_user_question'
    | 'bot_item'
    | 'bot_task';

type AskUserQuestionOption = {
    label: string;
    description?: string;
};

type AskUserQuestionInput = {
    questions: Array<{
        id?: string;
        question: string;
        header?: string;
        options?: AskUserQuestionOption[];
        multi_select?: boolean;
    }>;
};

/**
 * Outcome the MCP `ask_user_question` tool handler resolves with; mirrors
 * `AcpAskUserOutcome` without importing from the permission module (the
 * claude-side MCP server stays flavor-agnostic — callers translate).
 */
export type HappyAskUserOutcome =
    | { status: 'answered'; answers: Array<{ id: string; selected: string[]; custom?: string }> }
    | { status: 'denied' | 'canceled'; reason?: string };

export const DEFAULT_AWARENESS_POLL_MS = 5 * 60_000;

type StartHappyServerOptions = {
    /**
     * When true (default), change_title writes metadata.name (web rename
     * semantics). Set false for Codex collab so child agents do not rename
     * the parent Berry Bot session; the parent launcher applies the title later.
     */
    emitTitleSummary?: boolean;
    enableChangeTitle?: boolean;
    enableLinkPr?: boolean;
    /**
     * How often to re-read hub githubPrAwareness and sync RegisteredTool
     * visibility for idle HTTP MCP clients (Claude). `0` disables polling.
     * Default 5 minutes. Tests may pass a shorter interval.
     */
    awarenessPollMs?: number;
    /**
     * When true (default), each HTTP MCP request applies cached link_pr
     * visibility and triggers a non-blocking background refresh if stale.
     * Tests can disable this to prove poll-only updates.
     */
    syncLinkPrOnRequest?: boolean;
    onChangeTitle?: (title: string) => void;
    /**
     * Session project cwd for resolving relative `spawn_peer` directories.
     * Prefer the launcher's effective cwd (including Codex `--cd` overrides).
     * Falls back to `skillLookup.workingDirectory`, then hub metadata.path.
     */
    workingDirectory?: string;
    skillLookup?: {
        workingDirectory: string;
        flavor: string;
    };
    /**
     * Register the MCP `ask_user_question` tool for agents whose own flavor
     * has no native ask-user tool over the wire (DSH's automation-only ACP
     * profile omits it). The escalate callback surfaces the questions to the
     * Berry Bot client as an interactive AskUserQuestion permission card and
     * resolves with the user's answer batch. The result text follows DSH's
     * native tool contract ({"answers":[{id,selected,custom?}]}; empty
     * selected without custom = skipped) so model behavior is identical to
     * flavors that ship the tool natively.
     */
    askUserTool?: {
        escalate: (input: AskUserQuestionInput) => Promise<HappyAskUserOutcome>;
    };
    /**
     * Restrict the server to an explicit subset of Berry Bot tools. Omit to keep
     * the historical behavior where launchers choose through the other flags.
     */
    enabledTools?: readonly BerryMcpToolName[];
};

/**
 * Resolve the base cwd for MCP spawn_peer relative directories.
 * Prefer launcher workingDirectory (Codex --cd), then skillLookup, then
 * session metadata.path so bridges without skillLookup still anchor to the
 * session tree instead of the long-lived Berry Bot process cwd.
 */
export function resolveMcpSpawnPeerCwd(options: {
    workingDirectory?: string | null
    skillWorkingDirectory?: string | null
    sessionPath?: string | null
}): string | undefined {
    const fromLauncher = (options.workingDirectory ?? '').trim()
    if (fromLauncher) return fromLauncher
    const fromSkill = (options.skillWorkingDirectory ?? '').trim()
    if (fromSkill) return fromSkill
    const fromSession = (options.sessionPath ?? '').trim()
    return fromSession || undefined
}

/** Registered on the MCP server, but never pre-approved via Claude --allowedTools. */
const CLAUDE_MANUAL_APPROVAL_BERRY_TOOLS = new Set([
    'display_media',
    'display_video',
    'ping_peer',
    'inspect_peer',
    'spawn_peer'
]);

/**
 * Map Berry Bot MCP tool names to Claude `--allowedTools` entries.
 * Keeps `display_media` / `display_video` (arbitrary local-path readers), `ping_peer`,
 * `inspect_peer`, and `spawn_peer` off the auto-allow list so they still prompt.
 * `list_peers` stays allowed (discovery shortlist only).
 */
export function toClaudeAllowedBerryMcpTools(toolNames: string[]): string[] {
    return toolNames
        .filter((toolName) => !CLAUDE_MANUAL_APPROVAL_BERRY_TOOLS.has(toolName))
        .map((toolName) => `mcp__berry__${toolName}`);
}

/**
 * Race an ask_user escalation against the MCP request's cancellation signal
 * (dsh sends notifications/cancelled when its 60s per-call timeout fires).
 * On abort the tool resolves with skip semantics immediately instead of
 * hanging until turn end; the underlying escalation promise is left to be
 * superseded by the model's retry or canceled at 'Prompt finished'.
 */
export function raceAskUserEscalation<T extends { status: string }>(
    escalate: Promise<T>,
    signal: AbortSignal | undefined
): Promise<T | { status: 'canceled'; reason: string }> {
    if (!signal) return escalate;
    return new Promise((resolve) => {
        let settled = false;
        const finish = (value: T | { status: 'canceled'; reason: string }) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            resolve(value);
        };
        const onAbort = () => {
            finish({ status: 'canceled', reason: 'the question was cancelled (agent timeout or retry)' });
        };
        if (signal.aborted) {
            onAbort();
            return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        escalate.then(finish, (error) => {
            finish({ status: 'canceled', reason: error instanceof Error ? error.message : String(error) } as { status: 'canceled'; reason: string });
        });
    });
}
type LinkPrMode = boolean | 'dynamic'

function createBerryMcpServer(
    client: ApiSessionClient,
    emitTitleSummary: boolean,
    enableChangeTitle: boolean,
    /**
     * `true`/`false` pin registration. `'dynamic'` registers `link_pr` and
     * toggles list visibility via RegisteredTool.enable/disable + list_changed
     * without destroying the MCP transport (stdio bridge caches its session).
     */
    enableLinkPr: LinkPrMode,
    skillLookup: StartHappyServerOptions['skillLookup'],
    askUserTool: StartHappyServerOptions['askUserTool'],
    workingDirectory: string | undefined,
    enabledTools: ReadonlySet<BerryMcpToolName>,
    onChangeTitle?: StartHappyServerOptions['onChangeTitle']
): {
    mcp: McpServer
    setLinkPrVisible?: (enabled: boolean) => void
} {
    const registerTool = (name: BerryMcpToolName, config: any, handler: any): void => {
        if (enabledTools.has(name)) {
            mcp.registerTool<any, any>(name, config, handler);
        }
    };
    const handler = async (title: string) => {
        logger.debug('[berryMCP] Changing title to:', title);
        try {
            if (!normalizeSessionDisplayTitle(title)) return { success: false, error: 'Title must not be empty' };
            if (!await client.refreshMetadata()) {
                return { success: false, error: 'Could not read the current title lock from the Hub.' };
            }
            if (client.getMetadata()?.titleLocked) {
                return { success: false, error: 'Session title is locked by the user. Only the user can unlock it.' };
            }
            if (!emitTitleSummary) {
                // Codex collab: acknowledge the tool call without writing.
                // Parent-thread mcp_tool_call_end applies the rename later.
                return { success: true };
            }
            if (!applySessionDisplayRename(client, title)) {
                return { success: false, error: 'Title must not be empty' };
            }
            if (!await client.flushMetadata()) {
                return { success: false, error: 'Title update could not be confirmed by the Hub.' };
            }
            // The user may lock the title while this write is in flight.
            // The ACK carries the Hub's preserved title and lock.
            if (client.getMetadata()?.titleLocked) {
                return { success: false, error: 'Session title is locked by the user. Only the user can unlock it.' };
            }
            if (onChangeTitle) {
                onChangeTitle(normalizeSessionDisplayTitle(title)!);
                if (!await client.flushMetadata()) {
                    return { success: false, error: 'Title update could not be confirmed by the Hub.' };
                }
                if (client.getMetadata()?.titleLocked) {
                    return { success: false, error: 'Session title is locked by the user. Only the user can unlock it.' };
                }
            }
            return { success: true };
        } catch (error) {
            return { success: false, error: String(error) };
        }
    };

    const mcp = new McpServer({
        name: "Berry Bot MCP",
        version: "1.0.0",
    });

    const changeTitleInputSchema: z.ZodTypeAny = z.object({
        title: z.string().describe('The new title for the chat session'),
    });

    const displayImageInputSchema: z.ZodTypeAny = z.object({
        path: z.string().describe('Absolute filesystem path of the local image to display to the human user. This file is sent for user display, not provided to the model for image inspection'),
        title: z.string().optional().describe('Optional display title or filename shown to the human user'),
    });

    const skillLookupInputSchema: z.ZodTypeAny = z.object({
        name: z.string().trim().min(1).max(128).describe('Exact skill name shown by Berry Bot skill autocomplete'),
    });

    const displayVideoInputSchema: z.ZodTypeAny = z.object({
        path: z.string().describe('Local filesystem path of the video to display inline (mp4 or webm)'),
        title: z.string().optional().describe('Optional display title or filename for the video'),
    });

    const displayMediaInputSchema: z.ZodTypeAny = z.object({
        path: z.string().describe('Local filesystem path of the media or file to send to the user'),
        title: z.string().trim().min(1).max(255).optional().describe('Optional display title or filename'),
    });

    // The hub marks a bot's home chat with `botId` on the bootstrap row; only
    // then are the ledger / task tools registered and hub receipts defaulted.
    const botId = (client.botId ?? '').trim() || undefined;

    /**
     * Settle how a delivered message's reply comes back; returns the note for
     * the tool result. `replyVia` beats `waitForReply`; a bot's home chat
     * defaults to the hub receipt (any flavor, survives restarts), every other
     * session to no reply unless it asked. A failed receipt registration falls
     * back to the historical in-process watch.
     */
    const settleReply = async (
        args: { waitForReply?: boolean; replyVia?: PeerReplyVia },
        task: { sessionId: string; localId?: string; flavor?: string | null }
    ): Promise<string> => {
        const via = resolveReplyVia({ replyVia: args.replyVia, waitForReply: args.waitForReply, botId });
        if (!via) return '';
        const result = await settlePeerReply({
            via,
            task,
            callerSessionId: client.sessionId,
            onHubFailure: 'forward',
            flavorSupported: supportsPeerReply(task.flavor),
            // The MCP server outlives the tool call, so the watch runs detached.
            forward: async ({ peerSessionId, taskLocalId, callerSessionId }) => {
                forwardPeerReply({ peerSessionId, taskLocalId, callerSessionId })
                    .catch((error) => logger.debug('[berryMCP] peer reply forwarding failed:', error));
            },
            registerReceipt: (childSessionId, receipt) => registerReceipt(childSessionId, receipt)
        });
        return result.note;
    };

    /** `--item`: attach a freshly opened worker to a ledger item. */
    const attachWorkerToItem = async (itemId: string | number, workerSessionId: string): Promise<string> => {
        if (!botId) return '';
        try {
            const item = await updateItem({ botId, itemId, fromSessionId: client.sessionId, body: { workerSessionId } });
            return `; attached to item #${item.number} [${item.status}] ${item.title}`;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return `; could not attach to item ${itemId} (${message}) — attach it with bot_item set workerSessionId=${workerSessionId}`;
        }
    };

    const pingPeerInputSchema: z.ZodTypeAny = z.object({
        sessionIdPrefix: z.string().trim().min(1).describe(SESSION_ID_PREFIX_PARAM_DESCRIPTION),
        message: z.string().min(1).describe('Message text to deliver to the target session'),
        deliveryMode: PeerDeliveryModeSchema.optional().describe(PEER_DELIVERY_MODE_DESCRIPTION),
        wake: z.boolean().optional().describe(PEER_WAKE_PARAM_DESCRIPTION),
        waitForReply: z.boolean().optional().describe(PEER_WAIT_FOR_REPLY_PARAM_DESCRIPTION),
        replyVia: z.enum(['caller', 'hub']).optional().describe(PEER_REPLY_VIA_PARAM_DESCRIPTION),
    });

    const spawnPeerInputSchema: z.ZodTypeAny = z.object({
        directory: z.string().trim().min(1)
            .describe('Working directory for the new session on the target machine (must exist there)'),
        message: z.string().min(1).describe('Required first user message (the remit). Empty spawn is a failed spawn.'),
        name: z.string().trim().min(1).max(SESSION_NAME_MAX_LENGTH).optional().describe('Session display name'),
        machine: z.string().trim().min(1).optional()
            .describe(
                'Optional target runner: hub machine UUID or hostname (metadata.host / displayName from GET /api/machines). '
                + 'Omit to spawn on this host.'
            ),
        agent: z.enum(CREATABLE_AGENT_FLAVORS as unknown as [string, ...string[]]).optional()
            .describe('Agent flavor override. When omitted, uses hub peerSpawnDefaults then stock claude.'),
        model: z.string().trim().min(1).optional()
            .describe('Model override for the resolved agent flavor.'),
        effort: z.string().trim().min(1).optional()
            .describe('Effort override (flavor-dependent).'),
        sessionType: z.enum(['simple', 'worktree']).optional()
            .describe('simple or worktree. Default simple (use directory as cwd). worktree creates a new tree from directory, which must be a git repository.'),
        permissionMode: PermissionModeSchema.optional()
            .describe(
                'Permission mode for the new session. Omit to use hub/stock default (yolo). '
                + 'Pass only to tighten or when the operator names a mode — do not clone the parent session.'
            ),
        waitForReply: z.boolean().optional().describe(PEER_WAIT_FOR_REPLY_PARAM_DESCRIPTION),
        replyVia: z.enum(['caller', 'hub']).optional().describe(PEER_REPLY_VIA_PARAM_DESCRIPTION),
        item: z.union([z.number().int().positive(), z.string().trim().min(1)]).optional().describe(
            'Bot only: ledger item (number or id) this worker delivers. The new session is attached as its worker.'
        ),
    });

    const maxInlineMediaBytes = 25 * 1024 * 1024;

    // BERRY_DISABLE_PEER_TOOLS=1 (or the hub toggle): peer tools are neither
    // registered nor advertised, so wrapped agents cannot browse or message
    // other sessions. Prefer this session's create-time snapshot over the
    // module-wide preference: one runner process hosts many sessions, and a
    // later bootstrap must not flip an already-running session (new-session-only).
    const peerToolsDisabled = client.peerToolsDisabled ?? isPeerToolsDisabled();

    const inspectPeerInputSchema: z.ZodTypeAny = z.object({
        sessionIdPrefix: z.string().trim().min(1).describe(SESSION_ID_PREFIX_PARAM_DESCRIPTION),
        messageLimit: z.number().int().min(1).max(100).optional().describe(
            'Recent message page size (default 30, max 100). Text snippets only.'
        ),
    });

    const listPeersInputSchema: z.ZodTypeAny = z.object({
        limit: z.number().int().min(1).max(100).optional().describe(
            'Max sessions to return (default 30, max 100). Newest updatedAt first.'
        ),
        includeInactive: z.boolean().optional().describe(LIST_PEERS_INCLUDE_INACTIVE_PARAM_DESCRIPTION),
    });

    async function displayInlineMedia(
        args: { path: string; title?: string },
        mediaKind: 'image' | 'video' | 'media',
        toolName: 'display_image' | 'display_video' | 'display_media'
    ) {
        const bytes = await readBoundedRegularFile(args.path, maxInlineMediaBytes);
        const mimeType = mediaKind === 'video'
            ? detectVideoMimeType(bytes)
            : mediaKind === 'image'
                ? detectImageMimeType(bytes)
                : detectDisplayMediaMimeType(bytes);
        if (!mimeType) {
            throw new Error(mediaKind === 'video' ? 'Unsupported video content' : 'Unsupported image content');
        }

        const media = registerGeneratedImage({
            id: randomUUID(),
            path: args.path,
            fileName: args.title,
            mimeType,
            bytes
        });

        const source: InlineMediaSource = {
            ingress: 'mcp',
            toolName,
        };

        client.sendAgentMessage({
            type: 'generated-image',
            imageId: media.id,
            fileName: media.fileName,
            mimeType: media.mimeType,
            id: randomUUID(),
            source,
        });

        return media;
    }
    if (enableChangeTitle) {
        registerTool('change_title', {
            description: buildChangeTitleToolDescription(),
            title: 'Change Chat Title',
            inputSchema: changeTitleInputSchema,
        }, async (args: { title: string }) => {
            const response = await handler(args.title);
            logger.debug('[berryMCP] Response:', response);
            const displayTitle = normalizeSessionDisplayTitle(args.title) ?? args.title;

            if (response.success) {
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `Successfully changed chat title to: "${displayTitle}"`,
                        },
                    ],
                    isError: false,
                };
            }

            return {
                content: [
                    {
                        type: 'text' as const,
                        text: `Failed to change chat title: ${response.error || 'Unknown error'}`,
                    },
                ],
                isError: true,
            };
        });
    }

    let setLinkPrVisible: ((enabled: boolean) => void) | undefined
    if (enableLinkPr !== false && enabledTools.has('link_pr')) {
        const linkPrInputSchema: z.ZodTypeAny = z.object({
            url: z.string().optional().describe('GitHub PR URL (https://github.com/owner/repo/pull/N)'),
            repo: z.string().optional().describe('owner/repo slug when not passing url'),
            number: z.number().int().positive().optional().describe('PR number when not passing url'),
            role: z.enum(['primary', 'secondary']).optional().describe('Defaults to primary'),
        });

        const linkPrTool = mcp.registerTool<any, any>('link_pr', {
            description: 'Attach the current Berry Bot session to a GitHub pull request. Call as soon as you open, adopt, or are handed a PR for this session\'s work. Requires hub githubPrAwareness. Self-session only.',
            title: 'Link Pull Request',
            inputSchema: linkPrInputSchema,
        }, async (args: { url?: string; repo?: string; number?: number; role?: 'primary' | 'secondary' }) => {
            if (enableLinkPr === 'dynamic') {
                const awarenessEnabled = await fetchGithubPrAwarenessEnabled();
                if (!awarenessEnabled) {
                    return {
                        content: [{
                            type: 'text' as const,
                            text: 'Failed to link PR: GitHub PR awareness is disabled in hub settings (Settings → General)',
                        }],
                        isError: true,
                    };
                }
            }

            const raw = args.url?.trim()
                || (args.repo && args.number ? `${args.repo}#${args.number}` : '')
            const parsed = parseGithubPrInput(raw)
            if (!parsed.ok) {
                return {
                    content: [{ type: 'text' as const, text: `Failed to link PR: ${parsed.error}` }],
                    isError: true,
                }
            }

            const ref = buildGithubPrExternalRef({
                repo: parsed.repo,
                number: parsed.number,
                url: parsed.url,
                role: args.role ?? 'primary',
                source: 'agent',
                linkedAt: Date.now(),
            })

            try {
                const response = await upsertSessionExternalRef(client.sessionId, ref)
                if (!response.ok) {
                    throw new Error(response.error ?? `HTTP ${response.status}`)
                }
                const persisted = response.externalRefs?.some((candidate) =>
                    isSameGithubPrIdentity(candidate, ref.repo, ref.number, new URL(ref.url).hostname)
                    && candidate.role === ref.role
                )
                if (!persisted) {
                    throw new Error('Hub did not persist the PR link (awareness may be disabled)')
                }
                return {
                    content: [{
                        type: 'text' as const,
                        text: `Linked ${parsed.repo}#${parsed.number} to this session`,
                    }],
                    isError: false,
                }
            } catch (error) {
                return {
                    content: [{
                        type: 'text' as const,
                        text: `Failed to link PR: ${error instanceof Error ? error.message : String(error)}`,
                    }],
                    isError: true,
                }
            }
        });
        if (enableLinkPr === 'dynamic') {
            linkPrTool.disable();
            // MCP SDK 1.25.1 enable()/disable() always emit tools/list_changed —
            // even when the flag is unchanged. Guard to avoid list→notify→list loops.
            setLinkPrVisible = (enabled) => {
                if (enabled === linkPrTool.enabled) return;
                if (enabled) linkPrTool.enable();
                else linkPrTool.disable();
            };
        }
    }

    registerTool('display_image', {
        description: DISPLAY_IMAGE_TOOL_DESCRIPTION,
        title: 'Display Image',
        inputSchema: displayImageInputSchema,
    }, async (args: { path: string; title?: string }) => {
        logger.debug('[berryMCP] Display image:', args.path);

        try {
            const image = await displayInlineMedia(args, 'image', 'display_image');

            return {
                content: [
                    {
                        type: 'text' as const,
                        text: `Displayed image: ${image.fileName}`,
                    },
                ],
                isError: false,
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.debug('[berryMCP] Failed to display image:', message);
            return {
                content: [
                    {
                        type: 'text' as const,
                        text: `Failed to display image: ${message}`,
                    },
                ],
                isError: true,
            };
        }
    });

    registerTool('display_video', {
        description: DISPLAY_VIDEO_TOOL_DESCRIPTION,
        title: 'Display Video',
        inputSchema: displayVideoInputSchema,
    }, async (args: { path: string; title?: string }) => {
        logger.debug('[berryMCP] Display video:', args.path);

        try {
            const video = await displayInlineMedia(args, 'video', 'display_video');

            return {
                content: [
                    {
                        type: 'text' as const,
                        text: `Displayed video: ${video.fileName}`,
                    },
                ],
                isError: false,
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.debug('[berryMCP] Failed to display video:', message);
            return {
                content: [
                    {
                        type: 'text' as const,
                        text: `Failed to display video: ${message}`,
                    },
                ],
                isError: true,
            };
        }
    });

    registerTool('display_media', {
        description: DISPLAY_MEDIA_TOOL_DESCRIPTION,
        title: 'Display Media',
        inputSchema: displayMediaInputSchema,
    }, async (args: { path: string; title?: string }) => {
        logger.debug('[berryMCP] Display media:', args.path);

        try {
            const media = await displayInlineMedia(args, 'media', 'display_media');
            return {
                content: [{ type: 'text' as const, text: `Displayed media: ${media.fileName}` }],
                isError: false,
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.debug('[berryMCP] Failed to display media:', message);
            return {
                content: [{ type: 'text' as const, text: `Failed to display media: ${message}` }],
                isError: true,
            };
        }
    });

    registerTool(SESSION_JOB_TOOL_NAME, {
        description: SESSION_JOB_TOOL_DESCRIPTION,
        title: 'Session-Attached Job',
        inputSchema: sessionJobInputSchema,
    }, async (args: SessionJobToolArgs) => {
        logger.debug('[berryMCP] session_job:', args.action, args.jobKey);
        const result = await handleSessionJobTool(args, client.sessionId);
        return {
            content: [{ type: 'text' as const, text: result.text }],
            isError: result.isError,
        };
    });

    // Ledger and schedules exist only for a bot's home chat (hub-marked).
    if (botId) {
        registerTool(BOT_ITEM_TOOL_NAME, {
            description: BOT_ITEM_TOOL_DESCRIPTION,
            title: 'Bot Ledger',
            inputSchema: botItemInputSchema,
        }, async (args: BotItemToolArgs) => {
            logger.debug('[berryMCP] bot_item:', args.action);
            const result = await handleBotItemTool(args, { botId, sessionId: client.sessionId });
            return {
                content: [{ type: 'text' as const, text: result.text }],
                isError: result.isError,
            };
        });

        registerTool(BOT_TASK_TOOL_NAME, {
            description: BOT_TASK_TOOL_DESCRIPTION,
            title: 'Bot Tasks',
            inputSchema: botTaskInputSchema,
        }, async (args: BotTaskToolArgs) => {
            logger.debug('[berryMCP] bot_task:', args.action);
            const result = await handleBotTaskTool(args, { botId, sessionId: client.sessionId });
            return {
                content: [{ type: 'text' as const, text: result.text }],
                isError: result.isError,
            };
        });
    }

    registerTool(SESSION_WAITING_TOOL_NAME, {
        description: SESSION_WAITING_TOOL_DESCRIPTION,
        title: 'Session Waiting (External Block)',
        inputSchema: sessionWaitingInputSchema,
    }, async (args: SessionWaitingToolArgs) => {
        logger.debug('[berryMCP] session_waiting:', args.action, args.reason);
        const result = await handleSessionWaitingTool(args, client);
        return {
            content: [{ type: 'text' as const, text: result.text }],
            isError: result.isError,
        };
    });

    if (!peerToolsDisabled) {
        registerTool('ping_peer', {
            description: PING_PEER_TOOL_DESCRIPTION,
            title: 'Ping Peer Session',
            inputSchema: pingPeerInputSchema,
        }, async (args: { sessionIdPrefix: string; message: string; deliveryMode?: PeerDeliveryMode; wake?: boolean; waitForReply?: boolean; replyVia?: PeerReplyVia }) => {
            logger.debug('[berryMCP] ping_peer:', args.sessionIdPrefix);
            try {
                const result = await pingPeer({
                    sessionIdPrefix: args.sessionIdPrefix,
                    message: args.message,
                    peerToolsDisabled,
                    deliveryMode: args.deliveryMode,
                    wake: args.wake === true,
                });
                const replyNote = await settleReply(args, result);
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: result.delivery === 'accepted'
                                ? `Accepted for ${result.sessionId}${result.resumed ? ' (resumed)' : ''} (${result.name}) localId=${result.localId} — delivery shows in the recipient chat when its runtime consumes it${result.steerNote ? ` (${result.steerNote})` : ''}${replyNote}`
                                : `${result.delivery} to ${result.sessionId}${result.resumed ? ' (resumed)' : ''} (${result.name}) localId=${result.localId}${replyNote}`,
                        },
                    ],
                    isError: false,
                };
            } catch (error) {
                const message = error instanceof PingPeerError
                    ? error.message
                    : error instanceof Error
                        ? error.message
                        : String(error);
                logger.debug('[berryMCP] ping_peer failed:', message);
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `Failed to ping peer: ${message}`,
                        },
                    ],
                    isError: true,
                };
            }
        });

        registerTool('spawn_peer', {
            description: SPAWN_PEER_TOOL_DESCRIPTION,
            title: 'Spawn Peer Session',
            inputSchema: spawnPeerInputSchema,
        }, async (args: {
            directory: string
            message: string
            name?: string
            machine?: string
            agent?: string
            model?: string
            effort?: string
            sessionType?: 'simple' | 'worktree'
            permissionMode?: string
            waitForReply?: boolean
            replyVia?: PeerReplyVia
            item?: number | string
        }) => {
            logger.debug('[berryMCP] spawn_peer:', args.directory, args.machine ? `machine=${args.machine}` : '');
            // Before anything is spawned: an item belongs to a bot's ledger.
            if (args.item !== undefined && !botId) {
                return {
                    content: [{ type: 'text' as const, text: 'Failed to spawn peer: item can only be attached by a bot\'s home chat (this session is not one); drop item and attach the worker with berry-bot item set <n> --worker <sessionId>' }],
                    isError: true,
                }
            }
            try {
                const metadata = client.getMetadata()
                const summaryMeta = toSessionSummaryMetadata(metadata)
                const result = await spawnPeer({
                    directory: args.directory,
                    cwd: resolveMcpSpawnPeerCwd({
                        workingDirectory,
                        skillWorkingDirectory: skillLookup?.workingDirectory,
                        sessionPath: metadata?.path,
                    }),
                    message: args.message,
                    name: args.name,
                    machine: args.machine,
                    agent: args.agent as Parameters<typeof spawnPeer>[0]['agent'],
                    model: args.model,
                    effort: args.effort,
                    sessionType: args.sessionType,
                    permissionMode: args.permissionMode as Parameters<typeof spawnPeer>[0]['permissionMode'],
                    parent: {
                        sessionId: client.sessionId,
                        name: metadata?.name ?? null,
                        agentSessionId: summaryMeta?.agentSessionId ?? null,
                    },
                    requireParent: true,
                    // A bot's workers carry the worker contract (report + stop before irreversible actions).
                    ...(botId ? { workerContract: { botId, botName: metadata?.name?.trim() || null } } : {}),
                });
                const itemNote = args.item !== undefined ? await attachWorkerToItem(args.item, result.sessionId) : '';
                const replyNote = await settleReply(args, result)
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `Spawned ${result.sessionId} (${result.name})${itemNote}${replyNote}`,
                        },
                    ],
                    isError: false,
                };
            } catch (error) {
                const message = error instanceof SpawnPeerError
                    ? error.message
                    : error instanceof Error
                        ? error.message
                        : String(error);
                logger.debug('[berryMCP] spawn_peer failed:', message);
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `Failed to spawn peer: ${message}`,
                        },
                    ],
                    isError: true,
                };
            }
        });

        registerTool('inspect_peer', {
            description: INSPECT_PEER_TOOL_DESCRIPTION,
            title: 'Inspect Peer Session',
            inputSchema: inspectPeerInputSchema,
        }, async (args: { sessionIdPrefix: string; messageLimit?: number }) => {
            logger.debug('[berryMCP] inspect_peer:', args.sessionIdPrefix);
            try {
                const result = await inspectPeer({
                    sessionIdPrefix: args.sessionIdPrefix,
                    messageLimit: args.messageLimit,
                    peerToolsDisabled,
                });
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: formatInspectPeerReport(result),
                        },
                    ],
                    isError: false,
                };
            } catch (error) {
                const message = error instanceof PingPeerError
                    ? error.message
                    : error instanceof Error
                        ? error.message
                        : String(error);
                logger.debug('[berryMCP] inspect_peer failed:', message);
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `Failed to inspect peer: ${message}`,
                        },
                    ],
                    isError: true,
                };
            }
        });

        registerTool('list_peers', {
            description: LIST_PEERS_TOOL_DESCRIPTION,
            title: 'List Peer Sessions',
            inputSchema: listPeersInputSchema,
        }, async (args: { limit?: number; includeInactive?: boolean }) => {
            logger.debug('[berryMCP] list_peers');
            try {
                const limit = args.limit ?? 30;
                const includeInactive = args.includeInactive === true;
                const sessions = await listPeerSessions({
                    limit: peerListFetchLimit(limit, { excludeCaller: true }),
                    peerToolsDisabled,
                    includeInactive,
                });
                const peerCount = sessions.filter((session) => session.id !== client.sessionId).length;
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: formatPeerSessionsList(sessions, {
                                maxRows: limit,
                                hasMore: peerCount > limit,
                                excludeSessionId: client.sessionId,
                                includeInactive,
                            }),
                        },
                    ],
                    isError: false,
                };
            } catch (error) {
                const message = error instanceof PingPeerError
                    ? error.message
                    : error instanceof Error
                        ? error.message
                        : String(error);
                logger.debug('[berryMCP] list_peers failed:', message);
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `Failed to list peers: ${message}`,
                        },
                    ],
                    isError: true,
                };
            }
        });
    }


    if (skillLookup) {
        registerTool('skill_lookup', {
            description: 'Load a Berry Bot skill by exact name. When a user message starts with $name, call this tool with that name before acting.',
            title: 'Look Up Skill',
            inputSchema: skillLookupInputSchema,
        }, async (args: { name: string }) => {
            logger.debug('[berryMCP] Looking up skill:', args.name);
            try {
                const skill = await resolveSkill(args.name, skillLookup.workingDirectory, {
                    flavor: skillLookup.flavor
                });
                if (!skill) {
                    throw new Error(`Skill not found: ${args.name}`);
                }

                const header = [
                    `Skill: ${skill.name}`,
                    ...(skill.description ? [`Description: ${skill.description}`] : [])
                ].join('\n');
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `${header}\n\n${skill.body}`,
                        },
                    ],
                    isError: false,
                };
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                logger.debug('[berryMCP] Failed to look up skill:', message);
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `Failed to look up skill: ${message}`,
                        },
                    ],
                    isError: true,
                };
            }
        });
    }

    if (askUserTool && enabledTools.has('ask_user_question')) {
        const askUserInputSchema: z.ZodTypeAny = z.object({
            questions: z.array(z.object({
                id: z.string().min(1).max(64).describe('Stable id for this question; echoed in the answer'),
                question: z.string().min(1).describe('The specific question to ask the user'),
                header: z.string().min(1).max(64).optional().describe('Optional short heading, such as "Confirm" or "Choose Mode"'),
                options: z.array(z.object({
                    label: z.string().min(1).describe('Short user-facing option label'),
                    description: z.string().optional().describe('One sentence explaining the tradeoff or impact'),
                })).optional().describe('Optional choices; put the recommended one first and append "(Recommended)"'),
                multi_select: z.boolean().optional().describe('Whether more than one option may be selected; defaults to false'),
            })).min(1).max(8).describe('Questions to ask the user before continuing'),
        });

        mcp.registerTool<any, any>('ask_user_question', {
            description: 'Ask brief, direct, self-contained questions about missing information, preferences, or decisions when you need a human answer before proceeding. Use user-facing terms; assume no knowledge of background work or internal names. The user answers through the Berry Bot chat UI (interactive option cards) and may take a while; if this call is cancelled (e.g. a 60s agent-side timeout) the questions may be re-asked. The result is an answer batch with one item per question id; an item with empty selected and no custom means the user skipped that question: continue without it, do not ask it again, and do not treat the skip as permission.',
            title: 'Ask User Question',
            inputSchema: askUserInputSchema,
        }, async (args: AskUserQuestionInput, extra: { signal?: AbortSignal }) => {
            logger.debug('[berryMCP] ask_user_question:', JSON.stringify(args.questions?.length ?? 0), 'question(s)');
            try {
                // DSH enforces a 60s per-call MCP timeout it cannot raise
                // (verified: the ACP mcpServers wire schema strips any
                // timeout override). When the timeout fires the client sends
                // notifications/cancelled and extra.signal aborts. Without
                // this race the escalation — and its interactive card — hang
                // until the turn ends while the model retries with a SECOND
                // card, stacking dialogs the user already started filling.
                // On cancel, return skip semantics immediately so the retry
                // cycle stays clean; the pending card is superseded by the
                // retry's escalation (AcpPermissionHandler.askUser) or
                // canceled at turn end.
                const outcome = await raceAskUserEscalation(askUserTool.escalate(args), extra?.signal);
                if (outcome.status === 'answered') {
                    return {
                        content: [
                            {
                                type: 'text' as const,
                                text: JSON.stringify({ answers: outcome.answers }),
                            },
                        ],
                        isError: false,
                    };
                }
                // Denied / canceled map onto DSH's skip semantics, not an
                // error: the model is instructed to continue without
                // re-asking and never to treat the skip as permission.
                const detail = outcome.reason ? ` (${outcome.reason})` : '';
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `User did not answer${detail}. Treat every question as skipped: continue useful work without asking again, and do not treat the skip as permission.`,
                        },
                    ],
                    isError: false,
                };
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                logger.debug('[berryMCP] ask_user_question failed:', message);
                return {
                    content: [
                        {
                            type: 'text' as const,
                            text: `Failed to surface the questions: ${message}`,
                        },
                    ],
                    isError: true,
                };
            }
        });
    }

    return { mcp, setLinkPrVisible };
}

function readMcpSessionId(req: IncomingMessage): string | undefined {
    const raw = req.headers['mcp-session-id'];
    if (typeof raw === 'string') {
        return raw;
    }
    if (Array.isArray(raw)) {
        return raw[0];
    }
    return undefined;
}

export async function startHappyServer(client: ApiSessionClient, options: StartHappyServerOptions = {}) {
    const emitTitleSummary = options.emitTitleSummary ?? true;
    const enableChangeTitle = options.enableChangeTitle ?? true;
    // Pin false/true for tests. Production omits the option → 'dynamic': keep
    // link_pr registered and toggle list visibility without destroying sessions.
    const linkPrMode: LinkPrMode = options.enableLinkPr === undefined
        ? 'dynamic'
        : options.enableLinkPr;
    const requestedTools = options.enabledTools ? new Set(options.enabledTools) : null;
    const includeTool = (name: BerryMcpToolName): boolean =>
        requestedTools === null || requestedTools.has(name);
    const peerToolsDisabled = client.peerToolsDisabled ?? isPeerToolsDisabled();
    const toolNames: BerryMcpToolName[] = [];
    if (enableChangeTitle && includeTool('change_title')) toolNames.push('change_title');
    if (linkPrMode !== false && includeTool('link_pr')) toolNames.push('link_pr');
    for (const name of ['display_image', 'display_video', 'display_media'] as const) {
        if (includeTool(name)) toolNames.push(name);
    }
    if (!peerToolsDisabled) {
        for (const name of ['list_peers', 'ping_peer', 'inspect_peer', 'spawn_peer'] as const) {
            if (includeTool(name)) toolNames.push(name);
        }
    }
    if (includeTool(SESSION_JOB_TOOL_NAME)) toolNames.push(SESSION_JOB_TOOL_NAME);
    // Bot tools ride on the hub's per-session marker, never on a machine flag.
    const botId = (client.botId ?? '').trim() || undefined;
    if (botId) {
        for (const name of [BOT_ITEM_TOOL_NAME, BOT_TASK_TOOL_NAME] as const) {
            if (includeTool(name)) toolNames.push(name);
        }
    }
    if (includeTool(SESSION_WAITING_TOOL_NAME)) toolNames.push(SESSION_WAITING_TOOL_NAME);
    if (options.skillLookup && includeTool('skill_lookup')) toolNames.push('skill_lookup');
    if (options.askUserTool && includeTool('ask_user_question')) toolNames.push('ask_user_question');
    if (toolNames.length === 0) {
        throw new Error('startHappyServer requires at least one enabled tool');
    }
    const enabledTools = new Set(toolNames);
    const transports = new Map<string, StreamableHTTPServerTransport>();
    const mcps = new Map<string, McpServer>();
    const linkPrVisibilitySyncers = new Set<(enabled: boolean) => void>();

    const awarenessPollMs = options.awarenessPollMs ?? DEFAULT_AWARENESS_POLL_MS;
    const awarenessCacheTtlMs = awarenessPollMs > 0 ? awarenessPollMs : DEFAULT_AWARENESS_POLL_MS;
    let cachedLinkPrEnabled: boolean | undefined;
    let lastLinkPrFetchedAt = 0;
    let linkPrRefreshInFlight: Promise<void> | null = null;
    let stopped = false;

    const applyLinkPrVisibility = (enabled: boolean): void => {
        for (const sync of linkPrVisibilitySyncers) {
            sync(enabled);
        }
    };

    const syncLinkPrVisibility = (force = false): Promise<void> => {
        if (linkPrMode !== 'dynamic' || !enabledTools.has('link_pr') || stopped) {
            return Promise.resolve();
        }
        const now = Date.now();
        if (!force && cachedLinkPrEnabled !== undefined && now - lastLinkPrFetchedAt < awarenessCacheTtlMs) {
            applyLinkPrVisibility(cachedLinkPrEnabled);
            return Promise.resolve();
        }
        if (linkPrRefreshInFlight) {
            return linkPrRefreshInFlight;
        }
        const task = fetchGithubPrAwarenessEnabled()
            .then((enabled) => {
                if (stopped) return;
                cachedLinkPrEnabled = enabled;
                lastLinkPrFetchedAt = Date.now();
                applyLinkPrVisibility(enabled);
            })
            .catch((error) => {
                logger.debug('[berryMCP] Failed to refresh githubPrAwareness:', error);
            })
            .finally(() => {
                if (linkPrRefreshInFlight === task) {
                    linkPrRefreshInFlight = null;
                }
            });
        linkPrRefreshInFlight = task;
        return task;
    };

    const createMcpTransport = () => {
        const { mcp, setLinkPrVisible } = createBerryMcpServer(
            client,
            emitTitleSummary,
            enableChangeTitle,
            linkPrMode,
            options.skillLookup,
            options.askUserTool,
            options.workingDirectory,
            enabledTools,
            options.onChangeTitle
        );
        if (setLinkPrVisible) {
            linkPrVisibilitySyncers.add(setLinkPrVisible);
            if (cachedLinkPrEnabled !== undefined) {
                setLinkPrVisible(cachedLinkPrEnabled);
            }
        }
        const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (sessionId) => {
                transports.set(sessionId, transport);
                mcps.set(sessionId, mcp);
            },
            onsessionclosed: (sessionId) => {
                transports.delete(sessionId);
                mcps.delete(sessionId);
                if (setLinkPrVisible) {
                    linkPrVisibilitySyncers.delete(setLinkPrVisible);
                }
                void mcp.close();
            },
        });
        void mcp.connect(transport);
        return transport;
    };

    const server = createServer(async (req, res) => {
        try {
            const sessionId = readMcpSessionId(req);
            const isNewSession = !sessionId;
            const transport = sessionId
                ? transports.get(sessionId)
                : createMcpTransport();
            // New sessions seed visibility from cache and trigger a non-blocking
            // background refresh if unpopulated or stale. Existing sessions also
            // refresh lazily in the background unless syncLinkPrOnRequest is false.
            if (isNewSession || options.syncLinkPrOnRequest !== false) {
                if (cachedLinkPrEnabled !== undefined) {
                    applyLinkPrVisibility(cachedLinkPrEnabled);
                }
                void syncLinkPrVisibility(false);
            }

            if (!transport) {
                if (!res.headersSent) {
                    res.writeHead(404).end();
                }
                return;
            }

            await transport.handleRequest(req, res);
        } catch (error) {
            logger.debug("Error handling request:", error);
            if (!res.headersSent) {
                res.writeHead(500).end();
            }
        }
    });

    const baseUrl = await new Promise<URL>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const addr = server.address() as AddressInfo;
            resolve(new URL(`http://127.0.0.1:${addr.port}`));
        });
    });

    const mcpUrl = baseUrl.toString();
    client.updateMetadata((metadata) => ({
        ...metadata,
        berryMcpUrl: mcpUrl,
    }));

    // Seed awareness asynchronously at startup without blocking startHappyServer,
    // and re-poll periodically (default 5 min) so idle HTTP clients still observe
    // Settings flips without hammering GET /cli/features.
    let awarenessPollTimer: ReturnType<typeof setInterval> | undefined;
    if (linkPrMode === 'dynamic' && enabledTools.has('link_pr')) {
        void syncLinkPrVisibility(true);
        if (awarenessPollMs > 0) {
            awarenessPollTimer = setInterval(() => {
                void syncLinkPrVisibility(true);
            }, awarenessPollMs);
            awarenessPollTimer.unref?.();
        }
    }
    return {
        url: mcpUrl,
        toolNames,
        stop: () => {
            logger.debug('[berryMCP] Stopping server');
            stopped = true;
            if (awarenessPollTimer) {
                clearInterval(awarenessPollTimer);
                awarenessPollTimer = undefined;
            }
            for (const mcp of mcps.values()) {
                mcp.close();
            }
            transports.clear();
            mcps.clear();
            linkPrVisibilitySyncers.clear();
            server.close();
        }
    };
}
