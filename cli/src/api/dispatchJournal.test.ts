import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DISPATCH_RECORD_TTL_MS, DispatchJournal, dispatchDigest } from './dispatchJournal'

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }))

const homes: string[] = []
afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function home(): string {
    const dir = mkdtempSync(join(tmpdir(), 'berry-dispatch-'))
    homes.push(dir)
    return dir
}

/** The records on disk for the one session a test here writes for: `[name, contents]` of each file. */
function onDisk(root: string, origin = 'https://hub.test', namespace = 'main', session = 's1', created = 1): Array<[string, string]> {
    const directory = join(root, 'pending-dispatch')
    let scopes: string[]
    try {
        scopes = readdirSync(directory)
    } catch {
        return []
    }
    expect(scopes).toHaveLength(1)
    return readdirSync(join(directory, scopes[0]!)).map(name => [name, readFileSync(join(directory, scopes[0]!, name), 'utf8')])
}

describe('DispatchJournal', () => {
    it('keeps each record to its own hub, namespace, session and session generation', () => {
        const root = home()
        const open = (ns = 'main', session = 's1', created = 1, origin = 'https://hub.test') =>
            new DispatchJournal(root, origin, ns, session, created)
        const first = open()
        first.received('a')
        expect(first.written('b', { digest: dispatchDigest('b') }))
        expect(open('other').restore().size).toBe(0)
        expect(open('main', 's2').restore().size).toBe(0)
        expect(open('main', 's1', 2).restore().size).toBe(0)
        expect(open('main', 's1', 1, 'https://elsewhere.test').restore().size).toBe(0)
        expect(open().restore().size).toBe(2)
    })

    it('answers for a prompt an earlier process of the session wrote down, and only from a record', () => {
        const root = home()
        const process = new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1)
        // Taken into the process's queue; the crash comes before it is written to the agent.
        process.received('never-left')
        // Written down as about to go out; the crash comes after.
        process.received('may-have-left')
        process.written('may-have-left', { digest: dispatchDigest('the prompt') })
        // Never seen by any process of this session.
        const after = new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1)
        after.restore()
        expect(after.get('never-left')).toMatchObject({ id: 'never-left', hop: 'received' })
        expect(after.get('may-have-left')).toEqual(expect.objectContaining({ id: 'may-have-left', hop: 'written', digest: dispatchDigest('the prompt') }))
        expect(after.provesNeverWritten('never-left')).toBe(true)
        // "It may have gone out" is not "it never did", and no record at all proves nothing either way.
        expect(after.provesNeverWritten('may-have-left')).toBe(false)
        expect(after.provesNeverWritten('never-seen')).toBe(false)
        expect(after.size).toBe(2)
    })

    it('holds no text: a file names the prompt, the hop, a digest and a time, nothing more', () => {
        const root = home()
        const process = new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1, () => 123)
        process.received('x')
        process.written('x', { digest: dispatchDigest('the secret prompt') })
        const [name, contents] = onDisk(root)[0]!
        expect(name).toMatch(/^[a-f0-9]{64}\.json$/)
        expect(contents).not.toContain('secret')
        expect(JSON.parse(contents)).toEqual({ id: 'x', hop: 'written', digest: dispatchDigest('the secret prompt'), at: 123 })
    })

    it('forgets a settled prompt on disk as well as in memory', () => {
        const root = home()
        const process = new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1)
        process.received('settled')
        process.received('kept')
        process.forget(['settled', 'not-there'])
        expect(process.get('settled')).toBeUndefined()
        expect(process.provesNeverWritten('kept')).toBe(true)
        expect(onDisk(root).map(([name]) => name)).toHaveLength(1)
        expect(new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1).restore().size).toBe(1)
    })

    it('drops a record read hours later instead of answering from it', () => {
        const root = home()
        let clock = 1_000_000
        const first = new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1, () => clock)
        first.received('fresh')
        first.received('stale')
        clock += 1
        first.forget(['stale'])
        first.received('stale')
        clock += DISPATCH_RECORD_TTL_MS + 1
        const later = new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1, () => clock)
        later.restore()
        expect(later.size).toBe(0)
        expect(later.provesNeverWritten('stale')).toBe(false)
        expect(onDisk(root)).toEqual([])
        // One read just inside its life is still a record.
        clock -= 2
        first.received('in-time')
        expect(new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1, () => clock).restore().get('in-time')?.hop).toBe('received')
    })

    it('drops a file that is not the record it says it is, rather than believing it', () => {
        const root = home()
        const process = new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1)
        process.received('genuine')
        const [[genuineName]] = onDisk(root)
        const scope = join(root, 'pending-dispatch', readdirSync(join(root, 'pending-dispatch'))[0]!)
        // Named for one prompt, says another.
        writeFileSync(join(scope, genuineName!), JSON.stringify({ id: 'someone-else', hop: 'received', at: Date.now() }))
        // Not JSON at all.
        writeFileSync(join(scope, 'ff'.repeat(32) + '.json'), '{half')
        // A field this format never had.
        writeFileSync(join(scope, 'ee'.repeat(32) + '.json'), JSON.stringify({ id: 'extra', hop: 'received', at: Date.now(), text: 'kept where it must not be' }))
        // A hop that does not exist.
        writeFileSync(join(scope, 'dd'.repeat(32) + '.json'), JSON.stringify({ id: 'odd-hop', hop: 'maybe', at: Date.now() }))
        // Not a record file by its name either: left alone, and not read.
        writeFileSync(join(scope, 'notes.txt'), 'x')
        const after = new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1)
        after.restore()
        expect(after.size).toBe(0)
        expect(after.provesNeverWritten('someone-else')).toBe(false)
        expect(after.provesNeverWritten('genuine')).toBe(false)
        // Every file that claimed to be a record is gone; the stray one was never touched.
        expect(onDisk(root)).toEqual([['notes.txt', 'x']])
    })

    it('reads nothing, and says nothing, when the place the records live cannot be read', () => {
        const root = home()
        // Something that is not a directory sits where the records go.
        writeFileSync(join(root, 'pending-dispatch'), 'not a directory')
        const process = new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1)
        expect(process.restore()).toBe(process)
        expect(process.size).toBe(0)
        // A receipt is best effort: nothing is held up for it.
        expect(() => process.received('a')).not.toThrow()
        expect(process.provesNeverWritten('a')).toBe(false)
        expect(() => process.forget(['a'])).not.toThrow()
    })

    it('says so, and sends nothing on the strength of it, when a record cannot be written', () => {
        const root = home()
        // No room to write in: a file stands where the records go.
        writeFileSync(join(root, 'pending-dispatch'), 'not a directory')
        const process = new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1)
        expect(() => process.received('a')).not.toThrow()
        expect(process.written('a', { digest: dispatchDigest('a') })).toBe(false)
        expect(process.get('a')).toBeUndefined()
        expect(process.provesNeverWritten('a')).toBe(false)
        // The same journal works again once there is somewhere to write.
        rmSync(join(root, 'pending-dispatch'))
        expect(process.written('b')).toBe(true)
        expect(process.get('b')).toMatchObject({ hop: 'written' })
    })

    it('writes each record whole, readable by its owner alone, leaving no temporary file behind', () => {
        const root = home()
        const process = new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1)
        process.received('a')
        process.written('b', { digest: dispatchDigest('b') })
        const files = onDisk(root)
        expect(files.map(([name]) => name).sort()).toEqual([dispatchDigest('a'), dispatchDigest('b')].map(digest => `${digest}.json`).sort())
        for (const [name] of files) {
            expect(statSync(join(root, 'pending-dispatch', readdirSync(join(root, 'pending-dispatch'))[0]!, name)).mode & 0o777).toBe(0o600)
        }
        expect(statSync(join(root, 'pending-dispatch')).mode & 0o777).toBe(0o700)
    })
})

describe('DispatchJournal: what a later process may ask the agent about', () => {
    it('keeps the digest, the id the launcher chose and the agent session next to the write, and never the text', () => {
        const root = home()
        const process = new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1, () => 1_000)
        process.received('p')
        expect(process.written('p', { digest: dispatchDigest('the secret prompt'), nativeId: 'uuid-1', session: 'native-9' })).toBe(true)
        expect(process.get('p')).toEqual({
            id: 'p', hop: 'written', digest: dispatchDigest('the secret prompt'), nativeId: 'uuid-1', session: 'native-9', at: 1_000,
        })
        expect(onDisk(root).some(([, contents]) => contents.includes('secret'))).toBe(false)
    })

    it('takes the id the agent will know a sent prompt by, once the launcher has chosen it', () => {
        const root = home()
        const process = new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1, () => 1_000)
        process.received('sent')
        process.received('not-sent')
        process.written('sent', { digest: dispatchDigest('x'), session: 'native-1' })
        process.noteNativeId(['sent', 'not-sent'], 'uuid-7')
        // Named where it was sent; untouched where it was not.
        expect(process.get('sent')).toEqual({ id: 'sent', hop: 'written', digest: dispatchDigest('x'), nativeId: 'uuid-7', session: 'native-1', at: 1_000 })
        expect(process.get('not-sent')?.nativeId).toBeUndefined()
        // And it is what a later process reads back.
        expect(new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1, () => 1_000).restore().get('sent')?.nativeId).toBe('uuid-7')
    })

    it('names the session of a prompt sent into one the agent had not created yet, once the agent says which it is', () => {
        const root = home()
        const process = new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1, () => 1_000)
        // The first prompt of a new session goes out before the agent has an id for it.
        process.received('first')
        process.written('first', { digest: dispatchDigest('x'), nativeId: 'uuid-1' })
        process.received('known')
        process.written('known', { digest: dispatchDigest('y'), session: 'native-1' })
        process.received('never-sent')
        process.noteSession(['first', 'known', 'never-sent'], 'native-7')
        // Named where nothing named it; a session already named is not replaced; a prompt not sent is not touched.
        expect(process.get('first')).toEqual({ id: 'first', hop: 'written', digest: dispatchDigest('x'), nativeId: 'uuid-1', session: 'native-7', at: 1_000 })
        expect(process.get('known')?.session).toBe('native-1')
        expect(process.get('never-sent')).toEqual({ id: 'never-sent', hop: 'received', at: 1_000 })
        // And it is what a later process reads back: without a session, "not on the record" could never be "never arrived".
        expect(new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1, () => 1_000).restore().get('first')?.session).toBe('native-7')
    })

    it('tells a prompt an earlier process wrote down as about to go out from one this process did', () => {
        const root = home()
        const first = new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1)
        first.received('inherited')
        first.received('settled-by-the-first')
        first.written('inherited', { digest: dispatchDigest('x') })
        first.written('settled-by-the-first', { digest: dispatchDigest('y') })
        first.forget(['settled-by-the-first'])

        const second = new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1).restore()
        expect(second.writtenByEarlierProcess('inherited')).toBe(true)
        expect(second.writtenByEarlierProcess('settled-by-the-first')).toBe(false)
        // This process takes the prompt over: from here on the record is its own.
        second.received('inherited')
        expect(second.writtenByEarlierProcess('inherited')).toBe(false)
        expect(second.get('inherited')?.hop).toBe('received')
        expect(second.written('inherited', { digest: dispatchDigest('x') })).toBe(true)
        expect(second.writtenByEarlierProcess('inherited')).toBe(false)
    })

    it('marks a prompt the agent may keep under another text, and takes the text the agent did keep it under', () => {
        const root = home()
        const process = new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1, () => 1_000)
        process.received('command')
        process.written('command', { digest: dispatchDigest('/skill:review src'), session: 'native-1', rewritten: true })
        expect(process.get('command')).toEqual({
            id: 'command', hop: 'written', digest: dispatchDigest('/skill:review src'), session: 'native-1', rewritten: true, at: 1_000,
        })
        // Pi wrote the skill's text: named for the record, next to the text sent — once, however often it is said.
        const kept = dispatchDigest('<skill name="review">Look at the changes…</skill>')
        process.noteForm(['command'], kept)
        process.noteForm(['command'], kept)
        expect(process.get('command')?.digests).toEqual([kept])
        // What is not a digest is not written; a prompt that never went out is not touched.
        process.noteForm(['command'], 'not a digest')
        process.received('never-sent')
        process.noteForm(['never-sent'], kept)
        expect(process.get('never-sent')).toEqual({ id: 'never-sent', hop: 'received', at: 1_000 })
        // And it is what a later process reads back.
        expect(new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1, () => 1_000).restore().get('command')).toMatchObject({
            rewritten: true, digests: [kept],
        })
        // Unmarked when the launcher said nothing: the mark is not inferred.
        process.written('plain', { digest: dispatchDigest('x') })
        expect(process.get('plain')?.rewritten).toBeUndefined()
    })

    it('gives an inherited "written" record way to "received" when the prompt is back in a queue, not sent', () => {
        // The agent's own record said the prompt never reached it, so the hub's delivery of it is the real one. What the
        // earlier process was about to do is no longer what is true: this process holds the prompt and has not sent it.
        const root = home()
        const first = new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1)
        first.received('p')
        first.written('p', { digest: dispatchDigest('p') })
        const second = new DispatchJournal(root, 'https://hub.test', 'main', 's1', 1).restore()
        second.received('p')
        expect(second.get('p')).toEqual({ id: 'p', hop: 'received', at: expect.any(Number) })
        expect(second.provesNeverWritten('p')).toBe(true)
    })
})
