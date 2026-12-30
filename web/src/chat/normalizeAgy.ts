import { asString, isObject } from '@berry/protocol'

// "RUN_COMMAND" → "Run command", "VIEW_FILE" → "View file".
export function humanizeAgyActionType(type: string): string {
    const words = type.toLowerCase().split('_').filter(Boolean)
    if (words.length === 0) return 'Tool'
    return words.map((w, i) => (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w)).join(' ')
}

// agy wraps each action result with framing that's noise in the chat: bookkeeping
// timestamps, a per-file metadata header (File Path/Total Lines/…) that just
// repeats the card title, the "line-number injected" note, and a model-directed
// instruction appended to write/edit confirmations. Strip all of it and keep the
// substantive result (file content, command output, edit confirmation).
export function stripAgyActionPreamble(content: string, name: string, rawActionName?: string): string {
    let result = content.replace(
        /^(?:Created At:.*(?:\r?\n|$))?(?:Completed At:.*(?:\r?\n|$))?/,
        ''
    )

    if (name === 'Read' || rawActionName === 'VIEW_FILE') {
        result = result
            .replace(/^(?:(?:File Path:|Total Lines:|Total Bytes:|Showing lines\b).*(?:\r?\n|$))+/, '')
            .replace(/^The following code has been modified to include a line number.*(?:\r?\n|$)/, '')
    }

    // An unpaired CODE_ACTION reaches here as "Code action", so gating on the
    // tool name alone would leave agy's model-directed instruction rendered to
    // the user. The action type is unambiguous on its own; the instruction
    // regex below is what actually anchors the strip.
    if (name === 'Write' || name === 'Edit' || rawActionName === 'CODE_ACTION') {
        result = result.replace(/\s*If relevant, proactively run terminal commands[\s\S]*$/, '')
    }

    return result.trim()
}

// agy's view_file result appends a trailing "The above content …" note — either
// "…shows the entire, complete file contents" (full read) or "…does NOT show the
// entire file contents. If you need to view …" (partial read). Strip whichever
// trailer is present (noise, and a non-numbered line would defeat the gutter
// offset below). The per-line "<n>: " prefixes are left in place: they carry the
// TRUE line numbers (important for partial reads), and the code-block renderer
// turns them into a correctly-offset gutter (see parseNumberedFileLines).
export function stripAgyReadArtifacts(content: string): string {
    return content
        .replace(/\n?The above content (?:shows|does NOT show)[\s\S]*$/, '')
        .trimEnd()
}

// Canonical tool id for agy's transitional "Inside the task-NNN log…" narration,
// rendered as a compact Send-Message-style chip instead of a full agent bubble.
export const AGY_TASK_LOG_TOOL = 'AgyTaskLog'

// Canonical tool id for agy's SYSTEM_MESSAGE entries (async/background task
// results). Rendered via a dedicated knownTools presentation (clipboard icon,
// "Background task" title) instead of a mislabeled "System message" tool card.
export const AGY_ASYNC_TASK_TOOL = 'AgyAsyncTask'

/**
 * agy delivers async/background task results as SYSTEM_MESSAGE entries wrapped in
 * framing:
 *   "The following is a <SYSTEM_MESSAGE> not actually sent by the user…
 *    <SYSTEM_MESSAGE>\n[Message] timestamp=… sender=…/task-228 … content=Task id
 *    "…/task-228" finished with result:\n\n<output>\n</SYSTEM_MESSAGE>"
 * Strip the framing to the substantive task result, and derive a one-line
 * summary (task id + outcome) for the card title.
 */
export function parseAgyAsyncTaskMessage(raw: string): { body: string; summary: string; isError: boolean } {
    let body = raw
    const contentEq = raw.indexOf('content=')
    const endTag = raw.indexOf('</SYSTEM_MESSAGE>')
    if (contentEq !== -1) {
        body = raw.slice(contentEq + 'content='.length, endTag !== -1 ? endTag : undefined)
    } else if (endTag !== -1) {
        body = raw.slice(0, endTag)
    }
    // agy pads the task output with leading tabs — de-indent for readability.
    body = body.replace(/^[\t ]+/gm, '').trim()

    const taskMatch = raw.match(/task-(\d+)/)
    const taskLabel = taskMatch ? `task-${taskMatch[1]}` : 'Background task'
    const failMatch = body.match(/failed with exit code:?\s*(\d+)/i)
    const isError = Boolean(failMatch)
    let outcome = ''
    if (failMatch) outcome = `failed (exit ${failMatch[1]})`
    else if (/completed successfully/i.test(body)) outcome = 'completed'
    const summary = outcome ? `${taskLabel} · ${outcome}` : taskLabel
    return { body, summary, isError }
}

// Canonical tool id for agy's ERROR_MESSAGE entries — the runtime's feedback that
// the model emitted a malformed tool call. Rendered via a dedicated knownTools
// error presentation (alert icon, "Invalid tool call") instead of a mislabeled
// "Error message" tool card.
export const AGY_ERROR_TOOL = 'AgyError'

/**
 * agy's ERROR_MESSAGE payload is a tool-call parsing failure plus agent-directed
 * retry boilerplate:
 *   "Created At: …\nError invalid tool call: …\nError Message: … <reason>\n
 *    Guidance: You are trying to correct your previous tool call error … Do not
 *    apologize.\nRetries remaining: 4."
 * Strip the bookkeeping timestamp and the agent-directed guidance/retry counter
 * (noise for a reader), keep the substantive error, and derive a short title.
 */
export function parseAgyErrorMessage(raw: string): { body: string; summary: string } {
    const body = raw
        .replace(/^Created At:.*(?:\r?\n)?/gm, '')
        // Guidance runs to the end of the payload (retry counter included).
        .replace(/\n?Guidance:[\s\S]*$/, '')
        .replace(/\n?Retries remaining:.*$/m, '')
        .trim()
    const summary = /invalid tool call/i.test(raw) ? 'Invalid tool call' : 'Error'
    return { body, summary }
}

// agy names its tools differently from claude (run_command vs Bash, …) and its
// args use different keys per tool (write_to_file.CodeContent vs Write.content).
// Map the ones with a clear equivalent to the canonical tool id AND translate
// their args into the fields that tool's view reads, so the ToolCard renders the
// same rich view as the other flavors (Bash command, Read/Write file, Edit diff).
// Anything unmapped keeps its humanized label + generic key/value input.
type AgyToolSpec = { name: string; buildInput: (args: Record<string, unknown>) => Record<string, unknown> }
export const AGY_TOOL_SPECS: Record<string, AgyToolSpec> = {
    run_command: { name: 'Bash', buildInput: (a) => ({ command: a.CommandLine, cwd: a.Cwd }) },
    view_file: { name: 'Read', buildInput: (a) => ({ file_path: a.AbsolutePath ?? a.RelativePath }) },
    // Write: the view renders input.content under the file path.
    write_to_file: { name: 'Write', buildInput: (a) => ({ file_path: a.TargetFile, content: a.CodeContent }) },
    // Edit: the view renders a diff from old_string → new_string.
    replace_file_content: {
        name: 'Edit',
        buildInput: (a) => ({ file_path: a.TargetFile, old_string: a.TargetContent, new_string: a.ReplacementContent }),
    },
    grep_search: { name: 'Grep', buildInput: (a) => ({ pattern: a.Query ?? a.SearchQuery, path: a.SearchDirectory ?? a.SearchPath }) },
    list_dir: { name: 'LS', buildInput: (a) => ({ path: a.DirectoryPath ?? a.AbsolutePath }) },
}

// agy arg keys → the canonical input field names the ToolCard presentations read
// (command, file_path, pattern, …). Lets a Bash/Read card surface the command or
// path in its subtitle instead of showing nothing.
const AGY_ARG_KEY_MAP: Record<string, string> = {
    CommandLine: 'command',
    Cwd: 'cwd',
    AbsolutePath: 'file_path',
    RelativePath: 'file_path',
    TargetFile: 'file_path',
    FilePath: 'file_path',
    Path: 'path',
    DirectoryPath: 'path',
    Query: 'query',
    SearchQuery: 'query',
    Pattern: 'pattern',
    Url: 'url',
    URL: 'url',
}

// Bookkeeping args that aren't worth showing as tool input.
const AGY_ARG_NOISE = new Set(['toolAction', 'toolSummary', 'WaitMsBeforeAsync', 'Blocking'])

export function normalizeAgyToolInput(args: Record<string, unknown>): Record<string, unknown> | undefined {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(args)) {
        if (AGY_ARG_NOISE.has(key)) continue
        if (value === null || value === undefined || value === '') continue
        out[AGY_ARG_KEY_MAP[key] ?? key] = value
    }
    return Object.keys(out).length > 0 ? out : undefined
}

// Build the tool-call presentation for an agy action from the paired invocation
// (toolName + raw args) the CLI forwards. Falls back to the humanized action
// type when no invocation was paired (older sessions / unmatched actions).
export function mapAgyToolCall(
    toolName: string | null | undefined,
    actionType: string,
    args: Record<string, unknown> | undefined
): { name: string; input: Record<string, unknown> | undefined; description: string | null } {
    // agy attaches a one-line human summary of the action; use it as the card
    // description (the title slot) for a readable label.
    const description = args ? asString(args.toolSummary) ?? null : null
    const spec = toolName ? AGY_TOOL_SPECS[toolName] : undefined
    if (spec) {
        // Translate agy's per-tool args into the fields that tool's view reads,
        // dropping empties so an absent optional arg doesn't render a blank row.
        const built: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(spec.buildInput(args ?? {}))) {
            if (value !== null && value !== undefined && value !== '') built[key] = value
        }
        return { name: spec.name, input: Object.keys(built).length > 0 ? built : undefined, description }
    }
    // Unmapped tool: keep a humanized label, generic key/value input.
    const name = humanizeAgyActionType(toolName ?? actionType)
    const input = args ? normalizeAgyToolInput(args) : undefined
    return { name, input, description }
}

