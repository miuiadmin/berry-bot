/**
 * Streaming text reveal (ZCode-style opacity-only): wrap visible text tokens in
 * spans so newly mounted tokens can fade in via CSS (@starting-style + opacity
 * transition). The DOM text itself stays complete — no text is added gradually
 * by this plugin; assistant-ui's smooth streamer supplies incremental text.
 *
 * Tokens are CJK code points individually and Latin/number runs as words.
 * Text inside pre/code/svg/math is left untouched (syntax highlighting and
 * formulas mount atomically).
 */

const SKIP_TAGS = new Set(['pre', 'code', 'svg', 'math', 'script', 'style'])
const TOKEN_RE = /([\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]|[^\s\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]+|\s+)/gu

type HastText = { type: 'text'; value: string }
type HastElement = {
    type: 'element'
    tagName: string
    properties?: Record<string, unknown>
    children: HastNode[]
}
type HastNode = HastText | HastElement | { type: string; children?: HastNode[]; value?: unknown }

export function splitRevealTokens(text: string): string[] {
    return text.match(TOKEN_RE) ?? []
}

function transformNode(node: HastNode): HastNode {
    if (!node || typeof node !== 'object') return node
    if (node.type === 'text') {
        const value = (node as HastText).value
        if (typeof value !== 'string' || value.trim().length === 0) return node
        return {
            type: 'element',
            tagName: 'span',
            properties: {},
            children: splitRevealTokens(value).map((token) => {
                if (token.trim().length === 0) return { type: 'text', value: token } as HastText
                return {
                    type: 'element',
                    tagName: 'span',
                    properties: { 'data-zcode-reveal': 'new' },
                    children: [{ type: 'text', value: token }],
                } satisfies HastElement
            }),
        } satisfies HastElement
    }
    const element = node as HastElement
    if (element.type === 'element' && SKIP_TAGS.has(element.tagName)) return element
    const children = (element as { children?: HastNode[] }).children
    if (Array.isArray(children)) {
        ;(element as { children: HastNode[] }).children = children.map(transformNode)
    }
    return element
}

/** unified/rehype plugin (no options). Apply only while a message is streaming. */
export function rehypeStreamingReveal() {
    return (tree: unknown) => {
        if (tree && typeof tree === 'object' && Array.isArray((tree as { children?: HastNode[] }).children)) {
            const root = tree as { children: HastNode[] }
            root.children = root.children.map(transformNode)
        }
    }
}
