import { afterEach, describe, expect, it, vi } from 'vitest'
import * as zlib from 'node:zlib'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { readJsonlRecord, readJsonlRecordAsync, recordTime } from './agentRecordFile'
import { dispatchDigest } from './dispatchJournal'
import { AGENT_ABSENT_GRACE_MS, judgeByAgentRecord, type AgentRecord } from './deliveryEvidence'
import { claudeAgentRecordSource, readClaudeAgentRecord, readClaudeAgentRecordFile, readClaudeAgentRecordFileAsync } from '@/claude/agentRecord'
import { codexAgentRecordSource, codexPromptForms, readCodexAgentRecord, readCodexAgentRecordAsync, readCodexAgentRecordFile, readCodexAgentRecordFileAsync } from '@/codex/agentRecord'
import { piAgentRecordSource, readPiAgentRecordFile, readPiAgentRecordFileAsync } from '@/pi/agentRecord'
import { readDshAgentRecord, readDshAgentRecordFile } from '@/dsh/agentRecord'
import { readAgyAgentRecord } from '@/agy/agentRecord'

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

const roots: string[] = []
afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
    vi.unstubAllEnvs()
})

function root(): string {
    const dir = mkdtempSync(join(tmpdir(), 'agent-record-'))
    roots.push(dir)
    return dir
}

function write(path: string, ...lines: string[]): string {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, lines.length > 0 ? `${lines.join('\n')}\n` : '')
    return path
}

const WRITTEN_AT = Date.parse('2026-12-24T10:00:05.000Z')
const LATER = WRITTEN_AT + AGENT_ABSENT_GRACE_MS + 1
const digest = (text: string): string => dispatchDigest(text)

/** What the judge makes of a reader's answer for a prompt written into `session` at `WRITTEN_AT`. */
function verdictOf(text: string, session: string, record: ReturnType<typeof readClaudeAgentRecord>) {
    return judgeByAgentRecord({ digest: digest(text), session, at: WRITTEN_AT }, record, LATER)
}

describe('readJsonlRecord', () => {
    const keepKept = (line: Record<string, unknown>): boolean => line.type === 'kept'
    /** As many lines of about a kilobyte as asked for. */
    const bulk = (count: number): string[] => Array.from({ length: count }, () => JSON.stringify({ type: 'other', text: 'x'.repeat(1_000) }))
    const last = { type: 'kept', text: 'last' }

    it('reads whole lines only: a first line cut by the read and a last one torn by a crash are dropped', () => {
        const path = write(join(root(), 'log.jsonl'), '{"a":1}', '{"a":2}', '{"a":3', '{"a":')
        expect(readJsonlRecord(path)).toEqual({ objects: [{ a: 1 }, { a: 2 }], cut: false, whole: true })
        expect(readJsonlRecord(join(root(), 'missing.jsonl'))).toBeNull()
        expect(readJsonlRecord(write(join(root(), 'empty.jsonl')))).toEqual({ objects: [], cut: false, whole: true })
    })

    it('holds only the lines the reader keeps', () => {
        const path = write(join(root(), 'log.jsonl'), '{"type":"other","text":"1"}', '{"type":"kept","text":"a"}', '{"type":"other","text":"2"}', '{"type":"kept","text":"b"}')
        expect(readJsonlRecord(path, { keep: keepKept })!.objects.map((line) => line.text)).toEqual(['a', 'b'])
    })

    it('reads the end of a long file on its own, and all of it when asked about a moment that may lie before the end', () => {
        // Longer than is read at once: the last line is the end; the others lie before it.
        const path = write(join(root(), 'long.jsonl'), ...bulk(6_000), JSON.stringify(last))
        expect(readJsonlRecord(path, { keep: keepKept })).toEqual({ objects: [last], cut: true, whole: false })
        // With a moment: the whole file, for only all of it can show that something is missing.
        expect(readJsonlRecord(path, { since: 0, keep: keepKept })).toEqual({ objects: [last], cut: false, whole: true })
        // Unless it is longer than anything reads of one.
        expect(readJsonlRecord(path, { since: 0, keep: keepKept, maxBytes: 2 * 1024 * 1024 })).toEqual({ objects: [last], cut: true, whole: false })
    })

    /** Counts how many times the event loop gets to run something else; a read that holds the process up adds none. */
    function loopTurns(): { count: () => number; stop: () => void } {
        let count = 0
        let stopped = false
        const tick = (): void => {
            count++
            if (!stopped) setImmediate(tick)
        }
        setImmediate(tick)
        return { count: () => count, stop: () => { stopped = true } }
    }

    it('reads a long record without holding the process up, and gives the same answer as the reading that does', async () => {
        const path = write(join(root(), 'long.jsonl'), ...bulk(6_000), JSON.stringify(last))
        const sync = readJsonlRecord(path, { since: 0, keep: keepKept })
        // Read synchronously, it is one block, from beginning to end. Read a piece at a time, the loop is let go between
        // the pieces — six megabytes in seven pieces, and a turn of the loop for each.
        const turns = loopTurns()
        const before = turns.count()
        const pieces = await readJsonlRecordAsync(path, { since: 0, keep: keepKept })
        turns.stop()
        expect(pieces).toEqual(sync)
        expect(turns.count() - before).toBeGreaterThanOrEqual(5)
        // The same answers everywhere the synchronous reading gives one.
        expect(await readJsonlRecordAsync(path, { keep: keepKept })).toEqual(readJsonlRecord(path, { keep: keepKept }))
        expect(await readJsonlRecordAsync(path, { since: 0, keep: keepKept, maxBytes: 2 * 1024 * 1024 }))
            .toEqual(readJsonlRecord(path, { since: 0, keep: keepKept, maxBytes: 2 * 1024 * 1024 }))
        const short = write(join(root(), 'short.jsonl'), '{"type":"kept","text":"a"}')
        expect(await readJsonlRecordAsync(short, { keep: keepKept })).toEqual(readJsonlRecord(short, { keep: keepKept }))
        expect(await readJsonlRecordAsync(join(root(), 'missing.jsonl'))).toBeNull()
    })
})

describe('the agent\'s own record: Claude', () => {
    const SESSION = 'd98a312b-0000-4000-8000-000000000001'

    function transcript(...lines: string[]): string {
        const config = root()
        vi.stubEnv('CLAUDE_CONFIG_DIR', config)
        return write(join(config, 'projects', '-Users-x-y', `${SESSION}.jsonl`), ...lines)
    }

    it('holds the typed prompts — as pushed, or as the text blocks they became — and none of what Claude injects', () => {
        transcript(
            '{"type":"user","uuid":"u1","timestamp":"2026-12-24T09:59:00.000Z","message":{"role":"user","content":"deploy the release"}}',
            '{"type":"assistant","uuid":"a1","timestamp":"2026-12-24T10:00:06.000Z","message":{"role":"assistant","content":[{"type":"text","text":"Deploying"}]}}',
            '{"type":"user","uuid":"u2","timestamp":"2026-12-24T10:00:07.000Z","message":{"role":"user","content":"<system-reminder>attached: a.txt</system-reminder>"}}',
            '{"type":"user","isMeta":true,"uuid":"u3","timestamp":"2026-12-24T10:00:08.000Z","message":{"role":"user","content":"<local-command-stdout>ok</local-command-stdout>"}}',
            '{"type":"user","uuid":"u4","timestamp":"2026-12-24T10:00:09.000Z","message":{"role":"user","content":[{"type":"text","text":"look at this"},{"type":"text","text":"<system-reminder>IDE context</system-reminder>"}]}}',
            // Torn by the crash: its prompt never began.
            '{"type":"user","uuid":"u5","timestamp":"2026-12-24T10:00:10.000Z","message":{"role":"user","conte',
        )
        const record = readClaudeAgentRecord('/Users/x/y', SESSION)
        expect(record).not.toBeNull()
        expect(record!.complete).toBe(true)
        expect(record!.entries.map((entry) => entry.digest)).toEqual([digest('deploy the release'), digest('look at this')])
        expect(record!.entries[0]).toEqual({ digest: digest('deploy the release'), nativeId: 'u1', at: Date.parse('2026-12-24T09:59:00.000Z') })
    })

    it('settles a prompt written down and never accounted for: taken, never arrived, or not for this record to say', () => {
        const path = transcript('{"type":"user","uuid":"u1","timestamp":"2026-12-24T10:00:05.500Z","message":{"role":"user","content":"deploy the release"}}')
        const record = () => readClaudeAgentRecord('/Users/x/y', SESSION)!
        expect(verdictOf('deploy the release', SESSION, record())).toBe('invoked')
        expect(verdictOf('a prompt that is not on it', SESSION, record())).toBe('absent')
        // Too soon after the write to say it never arrived.
        expect(judgeByAgentRecord({ digest: digest('x'), session: SESSION, at: WRITTEN_AT }, record(), WRITTEN_AT + 1_000)).toBe('unknown')
        // No transcript for the session: nothing is read, nothing is concluded.
        rmSync(path)
        expect(record()).toBeNull()
        expect(verdictOf('deploy the release', SESSION, record())).toBe('unknown')
    })

    it('reads the end of a long transcript on its own: a prompt on it was taken, and one missing from it is for the whole record to say', () => {
        // More transcript than is read at once. Its lines are not in time order — Claude Code's bookkeeping carries
        // moments of its own — so where the read begins says nothing about what was written before it: until the whole
        // record has been read, a prompt missing from it is not "never arrived".
        const lines: string[] = ['{"type":"user","uuid":"old","timestamp":"2026-12-23T09:00:00.000Z","message":{"role":"user","content":"an old prompt"}}']
        let size = 0
        while (size < 5 * 1024 * 1024) {
            const line = JSON.stringify({ type: 'assistant', uuid: 'a', timestamp: '2026-12-24T09:30:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(100_000) }] } })
            lines.push(line)
            size += line.length
        }
        lines.push('{"type":"user","uuid":"new","timestamp":"2026-12-24T10:00:05.000Z","message":{"role":"user","content":"deploy the release"}}')
        const path = transcript(...lines)
        const end = readClaudeAgentRecordFile(path)!
        expect(end.entries.map((entry) => entry.digest)).toEqual([digest('deploy the release')])
        expect(end.coversSince).toBeNull()
        const OLD_AT = Date.parse('2026-12-23T09:00:00.000Z')
        expect(judgeByAgentRecord({ digest: digest('an old prompt'), session: SESSION, at: OLD_AT }, end, LATER)).toBe('unknown')
        // Until 2026-12-24 this was settled as never arrived, on the timestamp of the first line of the end alone.
        expect(judgeByAgentRecord({ digest: digest('a prompt that is not on it'), session: SESSION, at: WRITTEN_AT }, end, LATER)).toBe('unknown')
        // Asked about that moment, the whole transcript is read — and then it is had.
        const whole = readClaudeAgentRecordFile(path, WRITTEN_AT)!
        expect(whole.entries.map((entry) => entry.digest)).toEqual([digest('an old prompt'), digest('deploy the release')])
        expect(whole.coversSince).toBeUndefined()
        expect(judgeByAgentRecord({ digest: digest('a prompt that is not on it'), session: SESSION, at: WRITTEN_AT }, whole, LATER)).toBe('absent')
        expect(judgeByAgentRecord({ digest: digest('an old prompt'), session: SESSION, at: OLD_AT }, whole, LATER)).toBe('invoked')
        // A short transcript is the whole record.
        expect(readClaudeAgentRecordFile(transcript(lines.at(-1)!))!.coversSince).toBeUndefined()
    })

    /**
     * A transcript longer than is read at once: `early` lies before the end, with minutes of other lines on either
     * side of it.
     */
    function longTranscript(afterEarlyBytes: number): string {
        // Most of a long transcript is what the tools returned, kept as `user` lines: none of it can be a prompt.
        const filler = (timestamp: string, text: string): string => JSON.stringify({ type: 'user', uuid: 'a', timestamp, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: text }] } })
        const lines: string[] = [JSON.stringify({ type: 'user', uuid: 'before', timestamp: '2026-12-24T09:30:00.000Z', message: { role: 'user', content: 'a prompt from long before' } })]
        let size = 0
        while (size < 5 * 1024 * 1024) {
            const line = filler('2026-12-24T09:30:01.000Z', 'x'.repeat(100_000))
            lines.push(line)
            size += line.length
        }
        lines.push(JSON.stringify({ type: 'user', uuid: 'early', timestamp: '2026-12-24T09:59:59.000Z', message: { role: 'user', content: 'the early prompt' } }))
        size = 0
        while (size < afterEarlyBytes) {
            // Not only ASCII: a piece boundary must not split a character.
            const line = filler('2026-12-24T10:00:00.000Z', '結' + 'y'.repeat(100_000))
            lines.push(line)
            size += line.length
        }
        lines.push('{"type":"user","uuid":"new","timestamp":"2026-12-24T10:00:05.000Z","message":{"role":"user","content":"deploy the release"}}')
        return transcript(...lines)
    }
    const EARLY_AT = Date.parse('2026-12-24T09:59:59.000Z')
    const digestsOf = (record: AgentRecord | null): Array<string | undefined> => record?.entries.map((entry) => entry.digest) ?? []

    it('reads a long transcript back, in pieces, when asked about a prompt older than its end', () => {
        const path = longTranscript(5 * 1024 * 1024)
        // On its own it reads the end, where that prompt is not.
        expect(digestsOf(readClaudeAgentRecordFile(path))).toEqual([digest('deploy the release')])
        // Asked about the moment it was written down, it reads everything — more than one piece of it, and no
        // character split where the pieces meet.
        const read = readClaudeAgentRecordFile(path, EARLY_AT - 5_000)!
        expect(digestsOf(read)).toEqual([digest('a prompt from long before'), digest('the early prompt'), digest('deploy the release')])
        expect(read.coversSince).toBeUndefined()
        expect(judgeByAgentRecord({ digest: digest('the early prompt'), session: SESSION, at: EARLY_AT }, read, LATER)).toBe('invoked')
        expect(judgeByAgentRecord({ digest: digest('a prompt that is not on it'), session: SESSION, at: EARLY_AT }, read, LATER)).toBe('absent')
        // Three times what is read in one piece.
        const longer = readClaudeAgentRecordFile(longTranscript(12 * 1024 * 1024), EARLY_AT - 5_000)!
        expect(digestsOf(longer)).toEqual(digestsOf(read))
    })

    it('reads a long transcript without holding the process up, giving the record the synchronous reading gives', async () => {
        const path = longTranscript(5 * 1024 * 1024)
        const sync = readClaudeAgentRecordFile(path, EARLY_AT - 5_000)!
        expect(digestsOf(sync)).toEqual([digest('a prompt from long before'), digest('the early prompt'), digest('deploy the release')])
        // What is read past holds nothing back: the tool results, most of the transcript, are not kept.
        expect(await readClaudeAgentRecordFileAsync(path, EARLY_AT - 5_000)).toEqual(sync)
        expect(await readClaudeAgentRecordFileAsync(path)).toEqual(readClaudeAgentRecordFile(path))
        // The session asks with the one that lets the process go on.
        const source = claudeAgentRecordSource({ path: '/Users/x/y', sessionId: SESSION })
        expect(await source.read(null, EARLY_AT - 5_000)).toEqual(sync)
        expect(await source.read(SESSION)).toEqual(readClaudeAgentRecordFile(path))
        expect(await claudeAgentRecordSource({ path: '/Users/x/y', sessionId: '../etc' }).read(null)).toBeNull()
        expect(await claudeAgentRecordSource({ path: '/Users/x/y', sessionId: null }).read(null)).toBeNull()
    })

    it('finds the prompt though the lines around it are not in time order', () => {
        // Claude Code's own bookkeeping lines carry moments of their own, so a real transcript is not in time order
        // (measured on this machine: every large one has steps backwards, the largest by four hours). Nothing here may
        // look for a moment by comparing times: the stretch is read, not searched — and until it has been, a prompt
        // missing from the end of one is not called never arrived.
        const lines: string[] = [JSON.stringify({ type: 'user', uuid: 'early', timestamp: '2026-12-24T09:59:59.000Z', message: { role: 'user', content: 'the early prompt' } })]
        // A line stamped four hours later than the prompt, written right after it — and then lines stamped before it.
        lines.push(JSON.stringify({ type: 'attachment', timestamp: '2026-12-24T13:59:59.000Z', attachment: { type: 'queued_command' } }))
        let size = 0
        while (size < 5 * 1024 * 1024) {
            const line = JSON.stringify({ type: 'assistant', uuid: 'a', timestamp: '2026-12-24T08:00:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(100_000) }] } })
            lines.push(line)
            size += line.length
        }
        lines.push('{"type":"user","uuid":"new","timestamp":"2026-12-24T10:00:05.000Z","message":{"role":"user","content":"deploy the release"}}')
        const path = transcript(...lines)
        const end = readClaudeAgentRecordFile(path)!
        expect(judgeByAgentRecord({ digest: digest('the early prompt'), session: SESSION, at: EARLY_AT }, end, LATER)).toBe('unknown')
        const whole = readClaudeAgentRecordFile(path, EARLY_AT - 5_000)!
        expect(judgeByAgentRecord({ digest: digest('the early prompt'), session: SESSION, at: EARLY_AT }, whole, LATER)).toBe('invoked')
    })

    it('says a prompt older than the most it reads is not for this record to settle, rather than never arrived', () => {
        // A record longer than anything is read of: the early prompt lies before where the read begins.
        const read = readWithReach(longTranscript(5 * 1024 * 1024), 4_500_000)
        expect(digestsOf(read)).toEqual([digest('deploy the release')])
        expect(read.coversSince).toBeNull()
        expect(judgeByAgentRecord({ digest: digest('the early prompt'), session: SESSION, at: EARLY_AT }, read, LATER)).toBe('unknown')
        expect(judgeByAgentRecord({ digest: digest('deploy the release'), session: SESSION, at: Date.parse('2026-12-24T10:00:05.000Z') }, read, LATER)).toBe('invoked')
    })

    /** The transcript as a reader with less reach than a real one has would read it. */
    function readWithReach(path: string, maxBytes: number): AgentRecord {
        const read = readJsonlRecord(path, { since: EARLY_AT - 5_000, maxBytes, keep: (line) => line.type === 'user' && typeof (line as { message?: { content?: unknown } }).message?.content === 'string' })!
        const entries = read.objects.map((body) => ({ digest: digest((body.message as { content: string }).content), nativeId: body.uuid as string, at: recordTime(body.timestamp) }))
        return { entries, complete: true, clockSlackMs: 5_000, coversSince: read.whole ? undefined : null }
    }

    it('refuses a session id that is not one', () => {
        expect(readClaudeAgentRecord('/Users/x/y', '../../etc/passwd')).toBeNull()
        expect(readClaudeAgentRecord('/Users/x/y', '')).toBeNull()
    })
})

describe('the agent\'s own record: Codex', () => {
    const THREAD = '019a0000-0000-7000-8000-000000000001'

    function rollout(...lines: string[]): { home: string; path: string } {
        const home = root()
        const path = join(home, 'sessions', '2026', '12', '24', `rollout-2026-12-24T10-00-00-${THREAD}.jsonl`)
        write(path, ...lines)
        return { home, path }
    }
    const env = (home: string): NodeJS.ProcessEnv => ({ CODEX_HOME: home })
    const META = '{"timestamp":"2026-12-24T10:00:00.000Z","type":"session_meta","payload":{"id":"' + THREAD + '","cwd":"/Users/x/y"}}'
    const STARTED = (time: string): string => `{"timestamp":"${time}","type":"event_msg","payload":{"type":"task_started","turn_id":"t"}}`

    it('holds the typed text of each turn the thread was given, as written up to 0.146', () => {
        rollout(
            META,
            STARTED('2026-12-24T10:00:05.000Z'),
            '{"timestamp":"2026-12-24T10:00:05.100Z","type":"turn_context","payload":{}}',
            '{"timestamp":"2026-12-24T10:00:05.500Z","type":"event_msg","payload":{"type":"user_message","message":"deploy the release"}}',
            '{"timestamp":"2026-12-24T10:00:06.000Z","type":"event_msg","payload":{"type":"agent_message","message":"Deploying"}}',
        )
        const { entries, complete } = readCodexAgentRecord(THREAD, env(roots.at(-1)!))!
        expect(entries).toEqual([{ digest: digest('deploy the release'), at: Date.parse('2026-12-24T10:00:05.500Z') }])
        expect(complete).toBe(true)
    })

    it('holds them as written from 0.175 too: a completed item under the client id, and a response item', () => {
        // The shapes of a rollout the real codex-cli 0.175.0 wrote on 2026-12-24, for three turns started by this code.
        rollout(
            META,
            STARTED('2026-12-24T10:00:05.000Z'),
            '{"timestamp":"2026-12-24T10:00:05.100Z","type":"turn_context","payload":{"turn_id":"t"}}',
            // The context Codex puts in the thread's mouth is a user message too, and not a prompt.
            '{"timestamp":"2026-12-24T10:00:05.200Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>x</environment_context>"}],"internal_chat_message_metadata_passthrough":{"content_item_kinds":["environments.environment"]}}}',
            '{"timestamp":"2026-12-24T10:00:05.500Z","type":"response_item","payload":{"type":"message","id":"m1","role":"user","content":[{"type":"input_text","text":"deploy the release"}],"internal_chat_message_metadata_passthrough":{"turn_id":"t","content_item_kinds":["user.text"]}}}',
            '{"timestamp":"2026-12-24T10:00:05.501Z","type":"event_msg","payload":{"type":"item_completed","thread_id":"' + THREAD + '","turn_id":"t","item":{"type":"UserMessage","id":"m1","client_id":"local-1","content":[{"type":"text","text":"deploy the release","text_elements":[]}]}}}',
            '{"timestamp":"2026-12-24T10:00:05.600Z","type":"event_msg","payload":{"type":"item_completed","thread_id":"' + THREAD + '","turn_id":"t","item":{"type":"AgentMessage","id":"m2","content":[{"type":"Text","text":"Deploying"}]}}}',
        )
        const record = readCodexAgentRecord(THREAD, env(roots.at(-1)!))!
        const AT = Date.parse('2026-12-24T10:00:05.500Z')
        // Twice — once per shape — and under the client id where the rollout keeps one.
        expect(record.entries).toEqual([
            { digest: digest('deploy the release'), at: AT },
            { digest: digest('deploy the release'), nativeId: 'local-1', at: AT + 1 },
        ])
        expect(record.complete).toBe(true)
        expect(judgeByAgentRecord({ digest: digest('deploy the release'), nativeId: 'local-1', session: THREAD, at: AT - 200 }, record, LATER)).toBe('invoked')
        // By the id alone, and at once: within the grace.
        expect(judgeByAgentRecord({ nativeId: 'local-1', session: THREAD, at: AT - 200 }, record, AT + 1)).toBe('invoked')
    })

    it('finds a prompt that names files by any of the forms its pieces may have been written down in', () => {
        rollout(
            META,
            STARTED('2026-12-24T10:00:05.000Z'),
            // A prompt that names a file goes to the app-server as pieces, and is kept as pieces.
            '{"timestamp":"2026-12-24T10:00:05.500Z","type":"event_msg","payload":{"type":"item_completed","turn_id":"t","item":{"type":"UserMessage","id":"m1","content":[{"type":"text","text":"look at ","text_elements":[]},{"type":"mention","name":"README.md","path":"README.md"},{"type":"text","text":" please","text_elements":[]}]}}}',
        )
        const forms = codexPromptForms([
            { type: 'text', text: 'look at ' },
            { type: 'mention', name: 'README.md', path: 'README.md' },
            { type: 'text', text: ' please' },
        ])!
        expect(forms).toEqual(['look at \n please', 'look at  please', 'look at   please'])
        const record = readCodexAgentRecord(THREAD, env(roots.at(-1)!))!
        const AT = Date.parse('2026-12-24T10:00:05.500Z')
        const written = { digest: digest('look at @"README.md" please'), session: THREAD, at: AT - 200 }
        // By the text as the hub sent it alone, it is not to be found — and so would be sent again.
        expect(judgeByAgentRecord(written, record, AT + 60_000)).toBe('absent')
        expect(judgeByAgentRecord({ ...written, digests: forms.map(digest) }, record, AT + 60_000)).toBe('invoked')
        // One text is its own form: nothing else is written down for it.
        expect(codexPromptForms([{ type: 'text', text: 'one text' }])).toBeUndefined()
    })

    it('vouches for a missing prompt only when it has made sense of the file: every turn begun has its prompt', () => {
        // Until 2026-12-24 a build that knew only the first shape read a rollout written by 0.175.0 — three turns, no
        // `user_message` in any of them — found no prompt, and called the record complete.
        const { path } = rollout(
            META,
            STARTED('2026-12-24T10:00:05.000Z'),
            '{"timestamp":"2026-12-24T10:00:05.500Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"SomethingNew","content":[{"type":"text","text":"deploy the release"}]}}}',
            STARTED('2026-12-24T10:00:06.000Z'),
            '{"timestamp":"2026-12-24T10:00:06.500Z","type":"event_msg","payload":{"type":"something_else_again"}}',
        )
        const record = readCodexAgentRecordFile(path, 0)!
        expect(record.entries).toEqual([])
        expect(record.complete).toBe(false)
        expect(judgeByAgentRecord({ digest: digest('deploy the release'), session: THREAD, at: WRITTEN_AT }, record, LATER)).toBe('unknown')
        // A thread that has begun no turn has taken no prompt: there, a missing one never arrived.
        const idle = rollout(META)
        expect(judgeByAgentRecord({ digest: digest('deploy the release'), session: THREAD, at: WRITTEN_AT }, readCodexAgentRecordFile(idle.path, 0)!, LATER)).toBe('absent')
    })

    it('reads a long rollout without holding the process up, past the agent\'s own words and what the commands printed', async () => {
        const noise = Array.from({ length: 60 }, (_, index) => index % 2 === 0
            ? JSON.stringify({ timestamp: '2026-12-24T10:00:05.600Z', type: 'event_msg', payload: { type: 'agent_message', message: 'x'.repeat(100_000) } })
            : JSON.stringify({ timestamp: '2026-12-24T10:00:05.700Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', aggregated_output: 'y'.repeat(100_000) } } }))
        const { home, path } = rollout(
            META,
            STARTED('2026-12-24T10:00:05.000Z'),
            '{"timestamp":"2026-12-24T10:00:05.500Z","type":"event_msg","payload":{"type":"user_message","message":"deploy the release"}}',
            ...noise,
            STARTED('2026-12-24T10:00:06.000Z'),
            '{"timestamp":"2026-12-24T10:00:06.500Z","type":"event_msg","payload":{"type":"user_message","message":"and then this"}}',
        )
        const sync = readCodexAgentRecordFile(path, 0)!
        expect(sync.entries.map((entry) => entry.digest)).toEqual([digest('deploy the release'), digest('and then this')])
        expect(sync.complete).toBe(true)
        expect(sync.coversSince).toBeUndefined()
        expect(await readCodexAgentRecordFileAsync(path, 0)).toEqual(sync)
        expect(await readCodexAgentRecordFileAsync(path)).toEqual(readCodexAgentRecordFile(path))
        vi.stubEnv('CODEX_HOME', home)
        expect(await readCodexAgentRecordAsync(THREAD, process.env, 0)).toEqual(sync)
        expect(await codexAgentRecordSource({ sessionId: THREAD }).read(null, 0)).toEqual(sync)
        expect(await codexAgentRecordSource({ sessionId: THREAD }).read('019a0000-0000-7000-8000-00000000ffff', 0)).toBeNull()
        expect(await codexAgentRecordSource({ sessionId: null }).read(null, 0)).toBeNull()
    })

    it('says nothing from a file that is not a rollout of a thread', () => {
        // A log format that no longer says whose it is must not read as "no prompt ever arrived".
        rollout('{"timestamp":"2026-12-24T10:00:05.000Z","type":"event_msg","payload":{"type":"user_message","message":"x"}}')
        expect(readCodexAgentRecord(THREAD, env(roots.at(-1)!))).toBeNull()
        expect(readCodexAgentRecord('019a0000-0000-7000-8000-00000000ffff', env(roots.at(-1)!))).toBeNull()
        expect(readCodexAgentRecord(THREAD, { CODEX_HOME: root() })).toBeNull()
    })
})

describe('the agent\'s own record: Pi', () => {
    const SESSION = '019a0000-0000-7000-8000-000000000002'

    it('holds the user messages of the session file, and proves that a prompt missing from it never began', () => {
        const file = write(
            join(root(), '-Users-x-y', `2026-12-24T09-00-00_000_${SESSION}.jsonl`),
            '{"id":"e1","type":"message","timestamp":"2026-12-24T10:00:05.500Z","message":{"role":"user","content":[{"type":"text","text":"deploy the release"}]}}',
            '{"id":"e2","type":"message","timestamp":"2026-12-24T10:00:06.000Z","message":{"role":"assistant","content":[{"type":"text","text":"Deploying"}]}}',
        )
        const record = readPiAgentRecordFile(file)!
        expect(record.entries).toEqual([{ digest: digest('deploy the release'), at: Date.parse('2026-12-24T10:00:05.500Z') }])
        expect(judgeByAgentRecord({ digest: digest('deploy the release'), session: SESSION, at: WRITTEN_AT }, record, LATER)).toBe('invoked')
        // Pi writes every prompt into the file before the model is asked with it — a steer at the turn boundary it is
        // delivered in. One that is not here never began, and the hub may send it again.
        expect(record.complete).toBe(true)
        expect(judgeByAgentRecord({ digest: digest('a prompt never written'), session: SESSION, at: WRITTEN_AT }, record, LATER)).toBe('absent')
        // Too soon after the write to say so: the agent may not have written it yet.
        expect(judgeByAgentRecord({ digest: digest('a prompt never written'), session: SESSION, at: WRITTEN_AT }, record, WRITTEN_AT + 1_000)).toBe('unknown')
        // A command is not found by its own text even when it ran: its record says so, and nothing is concluded.
        expect(judgeByAgentRecord({ digest: digest('/skill:review'), session: SESSION, at: WRITTEN_AT, rewritten: true }, record, LATER)).toBe('unknown')
        expect(readPiAgentRecordFile(join(root(), 'missing.jsonl'))).toBeNull()
    })

    it('finds a steer pi 1.8.0 delivered at a turn boundary, where it wrote the message before asking the model', () => {
        // The session file of the measured run: a prompt, its answer, then the steer written in at the boundary, then
        // the answer to both. A second steer, queued when the turn was stopped, is not in the file at all.
        const steer = 'and also this'
        const second = (offset: number) => new Date(WRITTEN_AT + offset * 1_000).toISOString()
        const user = (id: string, text: string, offset: number) => JSON.stringify({ type: 'message', id, timestamp: second(offset), message: { role: 'user', content: [{ type: 'text', text }], timestamp: WRITTEN_AT + offset * 1_000 } })
        const answer = (id: string, offset: number) => JSON.stringify({ type: 'message', id, timestamp: second(offset), message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop' } })
        const file = write(
            join(root(), '--private-tmp-work--', `2026-12-24T04-54-20-402Z_${SESSION}.jsonl`),
            JSON.stringify({ type: 'session', version: 3, id: SESSION, timestamp: second(-1) }),
            user('a1', 'first task', -1),
            answer('a2', 1),
            // The steer was sent while the turn ran (`WRITTEN_AT`), and written in at its boundary.
            user('a3', steer, 2),
            answer('a4', 3),
        )
        const record = readPiAgentRecordFile(file)!
        expect(record.entries.map((entry) => entry.digest)).toEqual([digest('first task'), digest(steer)])
        expect(record.coversSince).toBeUndefined()
        // The steer, sent while the turn ran and written down at its boundary: taken.
        expect(judgeByAgentRecord({ digest: digest(steer), session: SESSION, at: WRITTEN_AT }, record, LATER)).toBe('invoked')
        // The one that stayed in Pi's memory when the turn was stopped: not taken, provably.
        expect(judgeByAgentRecord({ digest: digest('and that too'), session: SESSION, at: WRITTEN_AT }, record, LATER)).toBe('absent')
    })

    it('says nothing about a prompt written before the end of a long session file, when only the end was read', () => {
        const bulk = Array.from({ length: 6_000 }, () => JSON.stringify({ type: 'message', timestamp: '2026-12-24T09:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(1_000) }] } }))
        const file = write(
            join(root(), '--private-tmp-work--', `2026-12-24T04-54-20-402Z_${SESSION}.jsonl`),
            '{"id":"e1","type":"message","timestamp":"2026-12-24T09:00:05.000Z","message":{"role":"user","content":[{"type":"text","text":"an hour ago"}]}}',
            ...bulk,
            '{"id":"e2","type":"message","timestamp":"2026-12-24T10:00:05.000Z","message":{"role":"user","content":[{"type":"text","text":"just now"}]}}',
        )
        const written = { digest: digest('between the two'), session: SESSION, at: Date.parse('2026-12-24T09:30:00.000Z') }
        const later = written.at + AGENT_ABSENT_GRACE_MS + 1
        // The end alone finds what is there and says nothing about what is not.
        const end = readPiAgentRecordFile(file)!
        expect(end.entries.map((entry) => entry.digest)).toEqual([digest('just now')])
        expect(end.coversSince).toBeNull()
        expect(judgeByAgentRecord(written, end, later)).toBe('unknown')
        // Asked about that prompt, the whole file is read (it is shorter than anything reads of one): a prompt missing
        // from it never began.
        const back = readPiAgentRecordFile(file, written.at)!
        expect(back.entries.map((entry) => entry.digest)).toEqual([digest('an hour ago'), digest('just now')])
        expect(back.coversSince).toBeUndefined()
        expect(judgeByAgentRecord(written, back, later)).toBe('absent')
        expect(judgeByAgentRecord({ ...written, digest: digest('an hour ago'), at: Date.parse('2026-12-24T09:00:00.000Z') }, back, later)).toBe('invoked')
    })

    it('reads a long session file without holding the process up, giving the record the synchronous reading gives', async () => {
        const bulk = Array.from({ length: 6_000 }, () => JSON.stringify({ type: 'message', timestamp: '2026-12-24T09:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(1_000) }] } }))
        const file = write(
            join(root(), '--private-tmp-work--', `2026-12-24T04-54-20-402Z_${SESSION}.jsonl`),
            '{"id":"e1","type":"message","timestamp":"2026-12-24T09:00:05.000Z","message":{"role":"user","content":[{"type":"text","text":"an hour ago"}]}}',
            ...bulk,
            '{"id":"e2","type":"message","timestamp":"2026-12-24T10:00:05.000Z","message":{"role":"user","content":[{"type":"text","text":"just now"}]}}',
        )
        const sync = readPiAgentRecordFile(file, Date.parse('2026-12-24T09:30:00.000Z'))!
        expect(sync.entries.map((entry) => entry.digest)).toEqual([digest('an hour ago'), digest('just now')])
        expect(sync.coversSince).toBeUndefined()
        expect(await readPiAgentRecordFileAsync(file, Date.parse('2026-12-24T09:30:00.000Z'))).toEqual(sync)
        expect(await readPiAgentRecordFileAsync(file)).toEqual(readPiAgentRecordFile(file))
        const source = piAgentRecordSource({ nativeSessionId: () => SESSION, nativeSessionFile: () => file })
        expect(await source.read(null, Date.parse('2026-12-24T09:30:00.000Z'))).toEqual(sync)
        expect(await readPiAgentRecordFileAsync(join(root(), 'missing.jsonl'))).toBeNull()
    })

    it('finds a prompt exactly as pi 1.8.0 keeps one, among the other lines of a real session file', () => {
        // The line types of a session file written by pi 1.8.0 in RPC mode, in order; the prompt is one sent with
        // line breaks, characters outside ASCII, quotes and trailing spaces, and comes out as it went in.
        const text = 'line one of the prompt\nline two: 日本語 🙂 and "quotes" and trailing spaces   '
        const file = write(
            join(root(), '--private-tmp-work--', `2026-12-24T04-54-20-402Z_${SESSION}.jsonl`),
            JSON.stringify({ type: 'session', version: 3, id: SESSION, timestamp: '2026-12-24T10:00:05.402Z', cwd: '/private/tmp/work' }),
            JSON.stringify({ type: 'model_change', id: 'e1e514aa', parentId: null, timestamp: '2026-12-24T10:00:05.805Z', provider: 'fake', modelId: 'fake-model' }),
            JSON.stringify({ type: 'thinking_level_change', id: 'f2a9310f', parentId: 'e1e514aa', timestamp: '2026-12-24T10:00:05.805Z', thinkingLevel: 'off' }),
            JSON.stringify({ type: 'message', id: 'a1', parentId: 'f2a9310f', timestamp: '2026-12-24T10:00:05.809Z', message: { role: 'system', content: [{ type: 'text', text: '' }], timestamp: 1798106405809 } }),
            JSON.stringify({ type: 'message', id: 'a2', parentId: 'a1', timestamp: '2026-12-24T10:00:05.809Z', message: { role: 'user', content: [{ type: 'text', text }], timestamp: 1798106405809 } }),
            JSON.stringify({ type: 'message', id: 'a3', parentId: 'a2', timestamp: '2026-12-24T10:00:08.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], timestamp: 1798106408000 } }),
        )
        const record = readPiAgentRecordFile(file)!
        expect(record.entries).toEqual([{ digest: dispatchDigest(text), at: Date.parse('2026-12-24T10:00:05.809Z') }])
        expect(judgeByAgentRecord({ digest: dispatchDigest(text), session: SESSION, at: WRITTEN_AT }, record, LATER)).toBe('invoked')
    })

    it('reads the session Pi is in now from the file Pi named, and an earlier one filed beside it', async () => {
        const directory = join(root(), '-Users-x-y')
        write(join(directory, `2026-12-24T09-00-00_000_${SESSION}.jsonl`), '{"id":"e1","type":"message","timestamp":"2026-12-24T09:00:05.000Z","message":{"role":"user","content":[{"type":"text","text":"an earlier session"}]}}')
        const current = write(join(directory, `2026-12-24T10-00-00_000_019a0000-0000-7000-8000-000000000009.jsonl`), '{"id":"f1","type":"message","timestamp":"2026-12-24T10:00:05.000Z","message":{"role":"user","content":[{"type":"text","text":"the current session"}]}}')
        let file: string | null = null
        const source = piAgentRecordSource({ nativeSessionId: () => '019a0000-0000-7000-8000-000000000009', nativeSessionFile: () => file })
        // Pi has not said where its session is yet: nothing is read.
        expect(await source.read(null)).toBeNull()
        file = current
        expect((await source.read(null))!.entries.map((entry) => entry.digest)).toEqual([digest('the current session')])
        expect((await source.read('019a0000-0000-7000-8000-000000000009'))!.entries).toHaveLength(1)
        // A prompt written into the session before this one.
        expect((await source.read(SESSION))!.entries.map((entry) => entry.digest)).toEqual([digest('an earlier session')])
        // Filed nowhere near, or not a session id at all.
        expect(await source.read('019a0000-0000-7000-8000-00000000ffff')).toBeNull()
        expect(await source.read('../etc/passwd')).toBeNull()
    })
})

describe('the agent\'s own record: DSH, compressed', () => {
    // What vitest runs on here may predate zstd compression; the shipped runtime (Bun) has it.
    const compress = (zlib as unknown as { zstdCompressSync?: (buffer: Buffer) => Buffer }).zstdCompressSync
    const itIfZstd = compress ? it : it.skip

    itIfZstd('decodes frames from the end back to the moment in question, and no further', () => {
        const session = 'f8a2bd3d-0000-4000-8000-000000000005'
        const prompt = (seq: number, time: number, text: string) => JSON.stringify({ type: 'user/message', seq, time, data: { content: [{ type: 'text', text }], source: { kind: 'user' } }, role: 'user' })
        const path = join(root(), 'session.v4.jsonl.zstd')
        mkdirSync(dirname(path), { recursive: true })
        const frame = (line: string): Buffer => compress!(Buffer.from(`${line}\n`))
        // One frame per append, as DSH writes them: an hour-old prompt, then two recent ones.
        writeFileSync(path, Buffer.concat([
            frame(JSON.stringify({ type: 'session', version: 4, id: session, time: 1797434400000 })),
            frame(prompt(1, 1797434405000, 'an hour ago')),
            frame(prompt(2, 1797439204000, 'deploy the release')),
            frame(prompt(3, 1797439205500, 'then write it up')),
        ]))
        const full = readDshAgentRecordFile(path, true, 1797439204000)!
        expect(full.entries.map((entry) => entry.digest)).toEqual([digest('deploy the release'), digest('then write it up')])
        expect(full.coversSince).toBeUndefined()
        // The whole log, when asked about something as old as it.
        expect(readDshAgentRecordFile(path, true, 0)!.entries).toHaveLength(3)
        // Asked only about the last prompt: the frame before it is as far back as the walk goes.
        const last = readDshAgentRecordFile(path, true, 1797439205500)!
        expect(last.entries.map((entry) => entry.digest)).toEqual([digest('then write it up')])
        expect(last.coversSince).toBeUndefined()
    })

    itIfZstd('leaves out a tail torn by a crash', () => {
        const session = 'f8a2bd3d-0000-4000-8000-000000000006'
        const path = join(root(), 'session.v4.jsonl.zstd')
        mkdirSync(dirname(path), { recursive: true })
        const whole = compress!(Buffer.from(`${JSON.stringify({ type: 'user/message', seq: 2, time: 1797439204000, data: { content: [{ type: 'text', text: 'deploy the release' }], source: { kind: 'user' } }, role: 'user' })}\n`))
        const torn = compress!(Buffer.from(`${JSON.stringify({ type: 'user/message', seq: 3, time: 1797439205500, data: { content: [{ type: 'text', text: 'never whole' }], source: { kind: 'user' } }, role: 'user' })}\n`))
        writeFileSync(path, Buffer.concat([whole, torn.subarray(0, torn.length - 9)]))
        const record = readDshAgentRecordFile(path, true, 0)!
        expect(record.entries.map((entry) => entry.digest)).toEqual([digest('deploy the release')])
    })
})

describe('the agent\'s own record: agy', () => {
    const SESSION = '019a0000-0000-7000-8000-000000000004'

    it('holds what a person typed, unwrapped from the block agy puts it in, and none of its own wake-ups', () => {
        const brain = root()
        write(
            join(brain, SESSION, '.system_generated', 'logs', 'transcript.jsonl'),
            '{"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE","created_at":"2026-12-24T10:00:00.000Z","content":"resume"}',
            '{"step_index":1,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-24T10:00:05.500Z","content":"<USER_REQUEST>\\ndeploy the release\\n</USER_REQUEST>\\n<ADDITIONAL_METADATA>ide: cursor</ADDITIONAL_METADATA>"}',
            '{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-24T10:00:06.000Z","content":"Deploying"}',
        )
        const record = readAgyAgentRecord(SESSION, brain)!
        expect(record.entries).toEqual([{ digest: digest('deploy the release'), at: Date.parse('2026-12-24T10:00:05.500Z') }])
        expect(judgeByAgentRecord({ digest: digest('deploy the release'), session: SESSION, at: WRITTEN_AT }, record, LATER)).toBe('invoked')
        expect(judgeByAgentRecord({ digest: digest('never arrived'), session: SESSION, at: WRITTEN_AT }, record, LATER)).toBe('unknown')
        // No conversation directory: no transcript to read.
        expect(readAgyAgentRecord('019a0000-0000-7000-8000-00000000ffff', brain)).toBeNull()
    })
})
