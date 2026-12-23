import { afterEach, describe, expect, it, vi } from 'vitest'
import * as zlib from 'node:zlib'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { readJsonlTail } from './agentRecordFile'
import { dispatchDigest } from './dispatchJournal'
import { AGENT_ABSENT_GRACE_MS, judgeByAgentRecord } from './deliveryEvidence'
import { readClaudeAgentRecord, readClaudeAgentRecordFile } from '@/claude/agentRecord'
import { readCodexAgentRecord } from '@/codex/agentRecord'
import { piAgentRecordSource, readPiAgentRecordFile } from '@/pi/agentRecord'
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

describe('readJsonlTail', () => {
    it('reads whole lines only: a first line cut by the read and a last one torn by a crash are dropped', () => {
        const path = write(join(root(), 'log.jsonl'), '{"a":1}', '{"a":2}', '{"a":3', '{"a":')
        expect(readJsonlTail(path)).toEqual({ objects: [{ a: 1 }, { a: 2 }], cut: false })
        expect(readJsonlTail(join(root(), 'missing.jsonl'))).toBeNull()
        expect(readJsonlTail(write(join(root(), 'empty.jsonl')))).toEqual({ objects: [], cut: false })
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

    it('says where a long transcript was only read from, so a prompt older than that is not called never arrived', () => {
        // More transcript than is read at once: what was written before the read begins was not looked for.
        const lines: string[] = ['{"type":"user","uuid":"old","timestamp":"2026-12-23T09:00:00.000Z","message":{"role":"user","content":"an old prompt"}}']
        let size = 0
        while (size < 5 * 1024 * 1024) {
            const line = JSON.stringify({ type: 'assistant', uuid: 'a', timestamp: '2026-12-24T09:30:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(100_000) }] } })
            lines.push(line)
            size += line.length
        }
        lines.push('{"type":"user","uuid":"new","timestamp":"2026-12-24T10:00:05.000Z","message":{"role":"user","content":"deploy the release"}}')
        const record = readClaudeAgentRecordFile(transcript(...lines))!
        expect(record.entries.map((entry) => entry.digest)).toEqual([digest('deploy the release')])
        expect(record.coversSince).toBeGreaterThanOrEqual(Date.parse('2026-12-24T09:30:00.000Z'))
        // Before where the read begins: not looked for.
        expect(judgeByAgentRecord({ digest: digest('an old prompt'), session: SESSION, at: WRITTEN_AT - 3_600_000 }, record, LATER)).toBe('unknown')
        expect(judgeByAgentRecord({ digest: digest('a prompt that is not on it'), session: SESSION, at: WRITTEN_AT }, record, LATER)).toBe('absent')
        // A transcript read whole covers all of it.
        expect(readClaudeAgentRecordFile(transcript(lines.at(-1)!))!.coversSince).toBeUndefined()
    })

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

    it('holds the typed text of each turn the thread was given', () => {
        rollout(
            '{"timestamp":"2026-12-24T10:00:00.000Z","type":"session_meta","payload":{"id":"' + THREAD + '","cwd":"/Users/x/y"}}',
            '{"timestamp":"2026-12-24T10:00:05.000Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>x</environment_context>"}]}}',
            '{"timestamp":"2026-12-24T10:00:05.500Z","type":"event_msg","payload":{"type":"user_message","message":"deploy the release"}}',
            '{"timestamp":"2026-12-24T10:00:06.000Z","type":"event_msg","payload":{"type":"agent_message","message":"Deploying"}}',
            '{"timestamp":"2026-12-24T10:00:07.000Z","type":"turn_context","payload":{}}',
        )
        const { entries, complete } = readCodexAgentRecord(THREAD, env(roots.at(-1)!))!
        expect(entries).toEqual([{ digest: digest('deploy the release'), at: Date.parse('2026-12-24T10:00:05.500Z') }])
        expect(complete).toBe(true)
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

    it('holds the user messages of the session file, and proves only that a prompt was taken', () => {
        const file = write(
            join(root(), '-Users-x-y', `2026-12-24T09-00-00_000_${SESSION}.jsonl`),
            '{"id":"e1","type":"message","timestamp":"2026-12-24T10:00:05.500Z","message":{"role":"user","content":[{"type":"text","text":"deploy the release"}]}}',
            '{"id":"e2","type":"message","timestamp":"2026-12-24T10:00:06.000Z","message":{"role":"assistant","content":[{"type":"text","text":"Deploying"}]}}',
        )
        const record = readPiAgentRecordFile(file)!
        expect(record.entries).toEqual([{ digest: digest('deploy the release'), at: Date.parse('2026-12-24T10:00:05.500Z') }])
        expect(judgeByAgentRecord({ digest: digest('deploy the release'), session: SESSION, at: WRITTEN_AT }, record, LATER)).toBe('invoked')
        // A prompt Pi has not got to yet is not on the file either: "not found" stays unknown.
        expect(judgeByAgentRecord({ digest: digest('never arrived'), session: SESSION, at: WRITTEN_AT }, record, LATER)).toBe('unknown')
        expect(readPiAgentRecordFile(join(root(), 'missing.jsonl'))).toBeNull()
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
