import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { playUserBubbleEntrance } from './userBubbleEntrance'

type Played = { element: Element; keyframes: Keyframe[]; options: KeyframeAnimationOptions }
let played: Played[]
const originalAnimate = Object.getOwnPropertyDescriptor(Element.prototype, 'animate')

/** An element with a box: jsdom lays nothing out. */
function box(height: number): HTMLElement {
    const element = document.createElement('div')
    element.getBoundingClientRect = () => ({ height, top: 0, bottom: height, left: 0, right: 300, width: 300, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    return element
}

function thread() {
    const viewport = box(530)
    const list = box(2_000)
    const row = box(60)
    const bubble = box(60)
    bubble.className = 'happy-user-bubble'
    row.append(bubble)
    list.append(row)
    viewport.append(list)
    document.body.append(viewport)
    return { viewport, list, row, bubble }
}

describe('playUserBubbleEntrance', () => {
    beforeEach(() => {
        played = []
        Object.defineProperty(Element.prototype, 'animate', {
            configurable: true,
            writable: true,
            value(this: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
                played.push({ element: this, keyframes, options })
                return { finished: Promise.resolve(), cancel: vi.fn() } as unknown as Animation
            },
        })
    })
    afterEach(() => {
        document.body.innerHTML = ''
        if (originalAnimate) Object.defineProperty(Element.prototype, 'animate', originalAnimate)
        else Reflect.deleteProperty(Element.prototype, 'animate')
    })

    it('fades the row in, in place: the thread does not move and the row is not scaled or offset', () => {
        const { row } = thread()
        expect(playUserBubbleEntrance({ row, reduceMotion: false })).toBe(true)
        // Only the row itself animates — never the list, never a second element of the row.
        expect(played.map((entry) => entry.element)).toEqual([row])
        // Opacity is all that runs: a message being taken swaps the row's footer content where the
        // row stands, and no transform or scroll can be caught mid-motion by that swap.
        const keyframes = played[0]!.keyframes as (Keyframe & { transform?: string })[]
        expect(keyframes).toEqual([{ opacity: 0 }, { opacity: 1 }])
        expect(keyframes.every((frame) => frame.transform === undefined)).toBe(true)
    })

    it('plays nothing where the page asks not to, or cannot, animate', () => {
        const { row } = thread()
        expect(playUserBubbleEntrance({ row, reduceMotion: true })).toBe(false)
        expect(played).toHaveLength(0)

        Reflect.deleteProperty(Element.prototype, 'animate')
        expect(playUserBubbleEntrance({ row, reduceMotion: false })).toBe(false)
    })
})
