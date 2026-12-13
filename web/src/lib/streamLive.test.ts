import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import {
    noteStreamEnded,
    noteStreamHandshake,
    noteStreamOpened,
    resetStreamLive,
    streamsAreLive,
    streamsTrusted,
    useStreamsLive,
    useStreamsTrusted,
} from './streamLive'

describe('the page\'s event streams', () => {
    afterEach(() => { resetStreamLive() })

    it('a page that never opened a stream trusts what it holds, as it always did', () => {
        const trusted = renderHook(() => useStreamsTrusted())
        expect(trusted.result.current).toBe(true)
        expect(streamsAreLive()).toBe(false)
    })

    it('a stream is live only between its handshake and its end, and the page is trusted while one is', () => {
        const view = renderHook(() => ({ live: useStreamsLive(), trusted: useStreamsTrusted() }))
        const first = {}
        act(() => { noteStreamOpened() })
        expect(view.result.current).toEqual({ live: false, trusted: false })

        act(() => { noteStreamHandshake(first) })
        expect(view.result.current).toEqual({ live: true, trusted: true })
        // Told twice of one handshake: still one stream.
        act(() => { noteStreamHandshake(first) })

        const second = {}
        act(() => { noteStreamOpened() })
        act(() => { noteStreamHandshake(second) })
        act(() => { noteStreamEnded(first) })
        expect(view.result.current).toEqual({ live: true, trusted: true })

        act(() => { noteStreamEnded(second) })
        expect(view.result.current).toEqual({ live: false, trusted: false })
        // A stream that never got its handshake, and one told of twice.
        act(() => { noteStreamEnded({}) })
        act(() => { noteStreamEnded(second) })
        expect(streamsAreLive()).toBe(false)
        expect(streamsTrusted()).toBe(false)
    })
})
