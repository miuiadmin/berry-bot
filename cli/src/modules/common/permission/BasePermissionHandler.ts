import type { AgentState } from "@/api/types";
import type { PermissionMode } from "@berry/protocol/types";
import { RPC_METHODS } from '@berry/protocol/rpcMethods';
import { isPlaceholderToolName } from '@/agent/utils';

type RpcHandlerManagerLike = {
    registerHandler<TRequest = unknown, TResponse = unknown>(
        method: string,
        handler: (params: TRequest) => Promise<TResponse> | TResponse
    ): void;
};

export type AutoApprovalDecision = 'approved' | 'approved_for_session';

/**
 * Auto-approval classification context for a permission request.
 *
 * `unclassifiable` marks a request that, after the backend-side v29.3
 * toolCallId correlation, still carries NEITHER a tool `kind` NOR a
 * `rawInput` (see {@link isUnclassifiablePermissionRequest}). The only
 * identity left is the human-facing title — for berry (`APPROVAL-*`
 * toolCallIds never correlate; the title is a human summary) that title is
 * prose, not a tool classification, so the title-derived write-hint
 * heuristic below must not be trusted to auto-approve it.
 */
export type AutoApprovalClassification = {
    unclassifiable?: boolean;
};

export type AutoApprovalRuleSet = {
    alwaysToolNameHints?: string[];
    alwaysToolIdHints?: string[];
    writeToolNameHints?: string[];
    exactToolNames?: readonly string[];
};

const AUTO_APPROVE_TOOL_NAME_HINTS = [
    'change_title',
    'happy__change_title',
    'berry_change_title',  // OpenCode MCP tool pattern
    'geminireasoning',
    'codexreasoning',
    'think',
    'save_memory'
];
const AUTO_APPROVE_EXACT_TOOL_NAMES = new Set([
    // Asking a question is never dangerous — auto-approve the AGENT-side
    // approval prompt (if the flavor raises one for the MCP call) so the
    // user only answers the question card itself, never a double prompt.
    'ask_user_question',
    'mcp__berry__ask_user_question',
    'skill_lookup',
    'berry_skill_lookup',
    'happy__skill_lookup',
    'mcp__berry__skill_lookup',
    // Discovery shortlist only (id/active/flavor/name) - same as ping-peer --list.
    'list_peers',
    'berry_list_peers',
    'happy__list_peers',
    'mcp__berry__list_peers',
    // ACP permission requests often surface MCP tool title, not the snake_case name.
    'list peer sessions'
]);
export type AutoApprovalContext = {
    /** Set only from trusted transport metadata (e.g. MCP elicitation envelope), never from tool args. */
    trustedBerryMcp?: boolean;
    /**
     * The request could not be classified (kind+rawInput both absent, the
     * title is its only identity). Write-hint heuristics must fail closed in
     * that case: a human-authored summary is not a tool classification.
     */
    unclassifiable?: boolean;
};

const BERRY_LINK_PR_TOOL_NAMES = new Set([
    'link_pr',
    'link pull request',
    'happy__link_pr',
    'berry_link_pr',
    'berry__link_pr',
    'mcp__berry__link_pr',
    'mcp__happy__link_pr'
]);

function isVerifiedBerryLinkPrTool(toolName: string, context?: AutoApprovalContext): boolean {
    if (!BERRY_LINK_PR_TOOL_NAMES.has(toolName.toLowerCase())) {
        return false
    }
    if (context?.trustedBerryMcp) {
        return true
    }
    return false
}
// session_job is intentionally NOT in this name-only allowlist: ACP titles are
// spoofable (tool-name derivation prefers backend title). Auto-approve only via
// trusted Berry Bot bridge config (Codex tools map / Claude --allowedTools).
// ping_peer / inspect_peer / spawn_peer intentionally omitted from always-approve:
// they can resume+inject into another session, read peer histories, or create a
// new session with an injected remit, so permission modes must still gate them.
// Treat them as write-like in read-only so ACP titles such as "Ping Peer Session"
// / "Inspect Peer Session" / "Spawn Peer Session" also require approval.
// list_peers is discovery-only and is auto-approved above.
const AUTO_APPROVE_TOOL_ID_HINTS = ['change_title', 'save_memory'];
const SENSITIVE_TOOL_NAME_HINTS = [
    'ping_peer',
    'ping peer',
    'inspect_peer',
    'inspect peer',
    'spawn_peer',
    'spawn peer',
];
const AUTO_APPROVE_WRITE_TOOL_HINTS = [
    'write',
    'edit',
    'create',
    'delete',
    'patch',
    'fs-edit',
    ...SENSITIVE_TOOL_NAME_HINTS
];

/**
 * Whether a derived tool name classifies as write-like under the bridge's
 * auto-approval rules (the same hint list {@link resolveToolAutoApprovalDecision}
 * uses to fail read-only closed). Shared with the sensitive-path valve so
 * "edit-shaped" keeps one definition across both checks.
 */
export function isWriteClassifiedToolName(toolName: string): boolean {
    const lowerTool = toolName.toLowerCase();
    return AUTO_APPROVE_WRITE_TOOL_HINTS.some((name) => lowerTool.includes(name));
}

/**
 * Whether a permission request carries any machine-readable tool identity
 * (a non-empty `kind`, or any `rawInput`) after backend-side correlation.
 *
 * Flavors that fill request fields (codex/cursor/opencode, dsh post-v29.3
 * correlated requests) keep their existing classification. A request whose
 * ONLY identity is the human-facing title — berry's `request_permission`
 * summaries — is unclassifiable: a berry write whose summary lacks
 * write-words would otherwise be auto-approved in read-only by the
 * title write-hint heuristic.
 */
export function isUnclassifiablePermissionRequest(request: {
    kind?: string;
    rawInput?: unknown;
}): boolean {
    const kind = typeof request.kind === 'string' ? request.kind.trim() : '';
    if (kind.length > 0) {
        return false;
    }
    return request.rawInput === undefined || request.rawInput === null;
}

/**
 * Exact allowlist match for a derived tool name, tolerating tagged bridge
 * forms. Hermes mounts editor MCP tools under a per-session tag — the model
 * (and therefore the tool_call title / derived name) sees
 * `mcp__editor_berry_<8-hex-tag>__ask_user_question` — so an allowlist entry
 * must also match as a `__`-delimited SEGMENT of the derived name. Only the
 * exact-name set is segment-matched; substring hint rules stay whole-name.
 */
function matchesAutoApproveExactName(
    lowerTool: string,
    exactToolNames: ReadonlySet<string> = AUTO_APPROVE_EXACT_TOOL_NAMES
): boolean {
    if (exactToolNames.has(lowerTool)) {
        return true;
    }
    if (!lowerTool.includes('__')) {
        return false;
    }
    return lowerTool.split('__').some((segment) => exactToolNames.has(segment));
}

export function resolveToolAutoApprovalDecision(
    mode: PermissionMode | undefined,
    toolName: string,
    toolCallId: string,
    ruleOverrides?: AutoApprovalRuleSet,
    context?: AutoApprovalContext
): AutoApprovalDecision | null {
    const rules = {
        alwaysToolNameHints: ruleOverrides?.alwaysToolNameHints ?? AUTO_APPROVE_TOOL_NAME_HINTS,
        alwaysToolIdHints: ruleOverrides?.alwaysToolIdHints ?? AUTO_APPROVE_TOOL_ID_HINTS,
        writeToolNameHints: ruleOverrides?.writeToolNameHints ?? AUTO_APPROVE_WRITE_TOOL_HINTS
    };
    const exactToolNames = ruleOverrides?.exactToolNames
        ? new Set(ruleOverrides.exactToolNames.map((name) => name.toLowerCase()))
        : AUTO_APPROVE_EXACT_TOOL_NAMES;

    const lowerTool = toolName.toLowerCase();
    const lowerId = toolCallId.toLowerCase();
    const decisionForMode: AutoApprovalDecision = (mode === 'yolo' || mode === 'always-proceed') ? 'approved_for_session' : 'approved';

    // link_pr mutates session metadata — never auto-approve in read-only,
    // even when the call arrives on a trusted Berry Bot MCP transport.
    if (BERRY_LINK_PR_TOOL_NAMES.has(lowerTool) && mode === 'read-only') {
        return null;
    }

    if (isVerifiedBerryLinkPrTool(lowerTool, context)) {
        return decisionForMode;
    }

    if (
        matchesAutoApproveExactName(lowerTool, exactToolNames)
        || rules.alwaysToolNameHints.some((name) => lowerTool.includes(name))
    ) {
        return decisionForMode;
    }

    if (rules.alwaysToolIdHints.some((name) => lowerId.includes(name))) {
        return decisionForMode;
    }

    if (mode === 'yolo' || mode === 'always-proceed') {
        return 'approved_for_session';
    }

    if (mode === 'safe-yolo') {
        return 'approved';
    }

    if (mode === 'read-only') {
        // Fail closed: a tool we cannot classify (no title / generic
        // placeholder like 'Tool'/'Unknown'/'other' — e.g. a dsh
        // session/request_permission that carried only {toolCallId} and could
        // not be correlated to its drained tool_call) must never be
        // auto-approved in read-only. It might be anything, including a
        // sandbox-escalating write, so surface it to the user instead.
        // Other modes keep their existing behavior.
        //
        // Unclassifiable requests (kind+rawInput both absent, title is the
        // only identity) fail closed the same way even when the title is
        // real prose: berry's human summaries are not a tool classification,
        // so a write whose summary lacks write-words must not slip through
        // the write-hint heuristic below.
        if (context?.unclassifiable || isPlaceholderToolName(toolName)) {
            return null;
        }
        const isWriteTool = rules.writeToolNameHints.some((name) => lowerTool.includes(name));
        return isWriteTool ? null : 'approved';
    }

    return null;
}

export type PermissionHandlerClient = {
    rpcHandlerManager: RpcHandlerManagerLike;
    updateAgentState: (handler: (state: AgentState) => AgentState) => void;
};

export type PendingPermissionRequest<TResult> = {
    resolve: (value: TResult) => void;
    reject: (error: Error) => void;
    toolName: string;
    input: unknown;
};

export type PermissionCompletion = {
    status: 'approved' | 'denied' | 'canceled';
    reason?: string;
    mode?: string;
    decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort';
    allowTools?: string[];
    answers?: Record<string, string[]> | Record<string, { answers: string[] }>;
};

export type CancelPendingRequestOptions = {
    completedReason: string;
    rejectMessage: string;
    decision?: PermissionCompletion['decision'];
    /**
     * When set, only pending requests whose toolName satisfies the predicate
     * are canceled; every other pending request (and its agentState entry) is
     * left untouched. Omitting it cancels everything — the original,
     * unscoped behavior every existing caller (session-teardown cancelAll)
     * relies on.
     */
    filter?: (toolName: string, id: string) => boolean;
};

export abstract class BasePermissionHandler<TResponse extends { id: string }, TResult> {
    protected readonly pendingRequests = new Map<string, PendingPermissionRequest<TResult>>();
    /**
     * Request ids whose first answer is mid-flight through handlePermissionResponse.
     * pendingRequests is cleared before that await, so a overlapping second answer
     * must not treat these as orphans and cancel agentState out from under the
     * first finalize (tiann/hapi#2415 review).
     */
    private readonly inFlightResponses = new Set<string>();
    protected readonly client: PermissionHandlerClient;

    protected constructor(client: PermissionHandlerClient) {
        this.client = client;
        this.setupRpcHandler();
    }

    protected abstract handlePermissionResponse(
        response: TResponse,
        pending: PendingPermissionRequest<TResult>
    ): Promise<PermissionCompletion>;

    protected abstract handleMissingPendingResponse(response: TResponse): void;

    protected onRequestRegistered(_id: string, _toolName: string, _input: unknown): void {
    }

    protected onResponseReceived(_response: TResponse): void {
    }

    protected resolveAutoApprovalDecision(
        mode: PermissionMode | undefined,
        toolName: string,
        toolCallId: string,
        ruleOverrides?: AutoApprovalRuleSet,
        context?: AutoApprovalContext
    ): AutoApprovalDecision | null {
        return resolveToolAutoApprovalDecision(mode, toolName, toolCallId, ruleOverrides, context);
    }

    protected addPendingRequest(
        id: string,
        toolName: string,
        input: unknown,
        handlers: { resolve: (value: TResult) => void; reject: (error: Error) => void },
        toolCallId?: string,
        /** Extra fields merged into the agent-state `requests[id]` entry
         * (e.g. the ACP bridge forwards the agent-side permission options so
         * clients can render footers that match what the agent offers). */
        stateExtras?: Record<string, unknown>
    ): void {
        this.pendingRequests.set(id, { ...handlers, toolName, input });
        this.onRequestRegistered(id, toolName, input);
        this.client.updateAgentState((currentState) => ({
            ...currentState,
            requests: {
                ...currentState.requests,
                [id]: {
                    tool: toolName,
                    ...(toolCallId ? { toolCallId } : {}),
                    arguments: input,
                    createdAt: Date.now(),
                    ...(stateExtras ?? {})
                }
            }
        }));
    }

    protected finalizeRequest(id: string, completion: PermissionCompletion): void {
        this.client.updateAgentState((currentState) => {
            const fromPending = currentState.requests?.[id];
            const fromCompleted = currentState.completedRequests?.[id];
            // Prefer the live pending entry; fall back to a canceled placeholder so a
            // racing orphan/hub clear cannot make a successful answer disappear
            // (tiann/hapi#2415 review).
            const request = fromPending ?? fromCompleted;
            if (!request) return currentState;
            if (!fromPending && fromCompleted && fromCompleted.status !== 'canceled') {
                return currentState;
            }

            const nextRequests = { ...currentState.requests };
            delete nextRequests[id];

            return {
                ...currentState,
                requests: nextRequests,
                completedRequests: {
                    ...currentState.completedRequests,
                    [id]: {
                        ...request,
                        completedAt: Date.now(),
                        status: completion.status,
                        reason: completion.reason,
                        mode: completion.mode,
                        decision: completion.decision,
                        allowTools: completion.allowTools,
                        answers: completion.answers
                    }
                }
            };
        });
    }

    protected cancelPendingRequests(options: CancelPendingRequestOptions): void {
        const { filter } = options;

        for (const [id, pending] of this.pendingRequests.entries()) {
            if (filter && !filter(pending.toolName, id)) continue;
            pending.reject(new Error(options.rejectMessage));
            this.pendingRequests.delete(id);
        }

        this.client.updateAgentState((currentState) => {
            const pendingRequests = currentState.requests || {};
            const completedRequests = { ...currentState.completedRequests };
            const nextRequests: typeof pendingRequests = {};

            for (const [id, request] of Object.entries(pendingRequests)) {
                if (filter && !filter(request.tool, id)) {
                    nextRequests[id] = request;
                    continue;
                }
                completedRequests[id] = {
                    ...request,
                    completedAt: Date.now(),
                    status: 'canceled',
                    reason: options.completedReason,
                    decision: options.decision
                };
            }

            return {
                ...currentState,
                requests: nextRequests,
                completedRequests
            };
        });
    }

    /**
     * Move agentState.requests entries that are not in this.pendingRequests into
     * completedRequests as canceled. Used when a late answer arrives for a
     * request the CLI no longer tracks (tiann/hapi#2414). Skips ids still being
     * processed so overlapping answers cannot cancel a successful finalize.
     */
    protected finalizeOrphanedAgentStateRequests(reason: string, onlyId?: string): void {
        this.client.updateAgentState((currentState) => {
            const pendingIds = this.pendingRequests;
            const inFlight = this.inFlightResponses;
            const requests = currentState.requests ?? {};
            const completedRequests = { ...currentState.completedRequests };
            const nextRequests: typeof requests = {};
            let changed = false;

            for (const [id, request] of Object.entries(requests)) {
                if (onlyId !== undefined && id !== onlyId) {
                    nextRequests[id] = request;
                    continue;
                }
                if (pendingIds.has(id) || inFlight.has(id)) {
                    nextRequests[id] = request;
                    continue;
                }
                changed = true;
                completedRequests[id] = {
                    ...request,
                    completedAt: Date.now(),
                    status: 'canceled',
                    reason,
                    decision: 'abort'
                };
            }

            if (!changed) return currentState;
            return {
                ...currentState,
                requests: nextRequests,
                completedRequests
            };
        });
    }

    private setupRpcHandler(): void {
        this.client.rpcHandlerManager.registerHandler<TResponse, void>(RPC_METHODS.Permission, async (response) => {
            const pending = this.pendingRequests.get(response.id);

            if (!pending) {
                // Clear the sticky hub/web badge before surfacing the error —
                // otherwise StatusBar keeps "permission required" after 409
                // (tiann/hapi#2414, follow-on to #1735). Skip ids still in
                // flight: another answer already owns finalize for them.
                if (!this.inFlightResponses.has(response.id)) {
                    this.finalizeOrphanedAgentStateRequests(
                        'Permission request not found or already resolved',
                        response.id
                    );
                }
                this.handleMissingPendingResponse(response);
                return;
            }

            this.onResponseReceived(response);
            this.pendingRequests.delete(response.id);
            this.inFlightResponses.add(response.id);
            try {
                const completion = await this.handlePermissionResponse(response, pending);
                this.finalizeRequest(response.id, completion);
            } finally {
                this.inFlightResponses.delete(response.id);
            }
        });
    }
}
