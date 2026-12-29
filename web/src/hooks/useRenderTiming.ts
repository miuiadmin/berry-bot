import { useLayoutEffect, useRef } from 'react'
import { recordWebDiagnostic } from '@/lib/webDiagnostics'

const MIN_RENDER_MS = 25
const MAX_RENDER_MS = 60_000

/**
 * Report a heavy component render as `name` when render + commit (and the
 * following animation frame, when available) is slow enough to matter.
 *
 * `key` names the render that matters: pass a value that changes when the
 * heavy input changes (list data, messagesVersion, …). Unrelated re-renders
 * with the same key are not measured. Timing starts in render and ends at
 * layout-effect commit; the rAF value additionally covers layout/paint up to
 * the next frame.
 */
export function useRenderTiming(
    name: string,
    key: unknown,
    attributes?: () => Record<string, unknown>,
    options: { minMs?: number; frame?: boolean } = {},
): void {
    const attributesRef = useRef(attributes)
    attributesRef.current = attributes
    const optionsRef = useRef(options)
    optionsRef.current = options

    const startedAtRef = useRef<number | null>(null)
    const keyRef = useRef(key)
    if (keyRef.current !== key || startedAtRef.current === null) {
        keyRef.current = key
        startedAtRef.current = typeof performance !== 'undefined' ? performance.now() : Date.now()
    }

    useLayoutEffect(() => {
        const startedAt = startedAtRef.current
        if (startedAt === null) return
        startedAtRef.current = null
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
        const commitMs = Math.round(now - startedAt)
        const minMs = optionsRef.current.minMs ?? MIN_RENDER_MS
        const attrs = attributesRef.current?.() ?? {}
        if (commitMs >= minMs && commitMs < MAX_RENDER_MS) {
            recordWebDiagnostic(name, commitMs, { ...attrs, phase: 'commit' })
        }
        if (optionsRef.current.frame === false || typeof requestAnimationFrame !== 'function') return
        const frame = requestAnimationFrame(() => {
            const frameNow = typeof performance !== 'undefined' ? performance.now() : Date.now()
            const frameMs = Math.round(frameNow - startedAt)
            // A tab suspended between commit and its next frame reports the
            // whole suspension as one frame (minutes); those are not jank.
            const visible = typeof document === 'undefined' || document.visibilityState === 'visible'
            if (visible && frameMs >= minMs && frameMs < MAX_RENDER_MS) {
                recordWebDiagnostic(name, frameMs, { ...attrs, phase: 'frame' })
            }
        })
        return () => cancelAnimationFrame(frame)
    }, [name, key])
}
