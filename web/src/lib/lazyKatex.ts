import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { Plugin } from 'unified'

// Matches block `$$...$$` and TeX bracket/paren delimiters `\[...\]` / `\(...\)`.
// Single `$` is intentionally excluded because `remarkMath` runs with
// `singleDollarTextMath: false` (currency & shell variables like `$HOME` are prose).
const MATH_DELIM_RE = /\$\$|\\\[|\\\(/

export function containsMathMarkup(text: string): boolean {
    return MATH_DELIM_RE.test(text)
}

type RehypePlugin = Plugin<[], any, any>

let cachedRehypeKatex: RehypePlugin | null = null
let pendingLoad: Promise<RehypePlugin> | null = null
const listeners = new Set<() => void>()

export function getLoadedRehypeKatex(): RehypePlugin | null {
    return cachedRehypeKatex
}

export function loadRehypeKatex(): Promise<RehypePlugin> {
    if (cachedRehypeKatex) return Promise.resolve(cachedRehypeKatex)
    if (!pendingLoad) {
        pendingLoad = import('rehype-katex')
            .then((mod) => {
                cachedRehypeKatex = mod.default as unknown as RehypePlugin
                for (const listener of listeners) {
                    listener()
                }
                return cachedRehypeKatex
            })
            .catch((error) => {
                pendingLoad = null
                throw error
            })
    }
    return pendingLoad
}

export function subscribeRehypeKatex(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
    }
}

function hasMathElement(node: unknown): boolean {
    if (!node || typeof node !== 'object') return false
    const element = node as {
        type?: string
        properties?: { className?: unknown }
        children?: unknown[]
    }
    if (element.type === 'element') {
        const className = element.properties?.className
        if (
            Array.isArray(className)
            && (className.includes('language-math')
                || className.includes('math-inline')
                || className.includes('math-display'))
        ) {
            return true
        }
    }
    if (Array.isArray(element.children)) {
        for (const child of element.children) {
            if (hasMathElement(child)) return true
        }
    }
    return false
}

/**
 * Rehype plugin that delegates to `rehype-katex` once loaded and otherwise
 * triggers a dynamic import on demand only when the HAST tree actually
 * contains a math node. Ordinary text/code chats never download KaTeX (~256 KiB).
 */
export const lazyRehypeKatex: RehypePlugin = function lazyRehypeKatexPlugin() {
    if (cachedRehypeKatex) {
        return cachedRehypeKatex.call(this)
    }
    return (tree: unknown) => {
        if (hasMathElement(tree)) {
            void loadRehypeKatex().catch(() => {})
        }
    }
}

const LAZY_REHYPE_PLUGINS = [lazyRehypeKatex]
const EMPTY_REHYPE_PLUGINS: RehypePlugin[] = []

/**
 * Returns the active rehype plugin list for a markdown surface. When `content`
 * is passed and contains no math delimiters, returns an empty list without
 * triggering a KaTeX fetch. Once `rehype-katex` loads, swaps the array
 * reference so React re-renders any mounted math blocks immediately.
 */
export function useMarkdownRehypePlugins(content?: string): RehypePlugin[] {
    const loaded = useSyncExternalStore(
        subscribeRehypeKatex,
        getLoadedRehypeKatex,
        getLoadedRehypeKatex
    )
    const hasMath = content === undefined ? true : containsMathMarkup(content)

    useEffect(() => {
        if (content !== undefined && hasMath && !loaded) {
            void loadRehypeKatex().catch(() => {})
        }
    }, [content, hasMath, loaded])

    return useMemo(() => {
        if (!hasMath) return EMPTY_REHYPE_PLUGINS
        return loaded ? [loaded] : LAZY_REHYPE_PLUGINS
    }, [hasMath, loaded])
}
