import { describe, expect, it } from 'vitest'
import { rehypeStreamingReveal, splitRevealTokens } from './rehype-streaming-reveal'

describe('rehypeStreamingReveal', () => {
    it('splits CJK into characters and Latin into words', () => {
        expect(splitRevealTokens('你好 world')).toEqual(['你', '好', ' ', 'world'])
    })

    it('wraps prose tokens but skips code and pre subtrees', () => {
        const tree = {
            type: 'root',
            children: [
                { type: 'element', tagName: 'p', children: [{ type: 'text', value: 'Hi 世界' }] },
                { type: 'element', tagName: 'pre', children: [{ type: 'text', value: 'const x = 1' }] },
                { type: 'element', tagName: 'code', children: [{ type: 'text', value: 'inline' }] },
            ],
        }
        rehypeStreamingReveal()(tree)
        const p = tree.children[0] as { children: Array<{ tagName?: string; children?: Array<{ properties?: Record<string, string>; children?: Array<{ value?: string }> }> }> }
        const spans = p.children[0].children ?? []
        expect(spans.filter((span) => span.properties?.['data-zcode-reveal'] === 'new').map((span) => span.children?.[0]?.value)).toEqual(['Hi', '世', '界'])
        expect((tree.children[1] as { children: Array<{ type: string; value?: string }> }).children[0]).toMatchObject({ type: 'text', value: 'const x = 1' })
        expect((tree.children[2] as { children: Array<{ type: string; value?: string }> }).children[0]).toMatchObject({ type: 'text', value: 'inline' })
    })
})
