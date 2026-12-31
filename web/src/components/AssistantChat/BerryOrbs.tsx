import { useEffect, useRef } from 'react'

// 16px icon slot, 20px SVG orb: 105 points on a Fibonacci sphere that rotate, then
// gather into a dot-matrix letter "B" (Berry / 树莓) for part of an 8.24s
// cycle. Cycle timing adapted from ZCode's ChatLoading Orbs (Apache-2.0); the
// target glyph is a simple 5×7 dotted B.
const ORB_POINT_COUNT = 105
const ORB_CYCLE_MS = 8240

// 5×7 dot-matrix B centered in a 20×20 viewBox.
const B_DOT_TARGETS: ReadonlyArray<readonly [number, number]> = [
    // top bar
    [4.5, 2.5], [7.25, 2.5], [10, 2.5], [12.75, 2.5],
    // upper bowl sides
    [4.5, 5], [15.5, 5],
    [4.5, 7.5], [15.5, 7.5],
    // middle bar
    [4.5, 10], [7.25, 10], [10, 10], [12.75, 10],
    // lower bowl sides
    [4.5, 12.5], [15.5, 12.5],
    [4.5, 15], [15.5, 15],
    // bottom bar
    [4.5, 17.5], [7.25, 17.5], [10, 17.5], [12.75, 17.5],
]

const B_TARGETS = new Map(
    B_DOT_TARGETS.map((point, index) => [
        Math.floor((index * ORB_POINT_COUNT) / B_DOT_TARGETS.length),
        point,
    ]),
)

const ORB_SPHERE = Array.from({ length: ORB_POINT_COUNT }, (_, index) => {
    const y = 1 - (index / (ORB_POINT_COUNT - 1)) * 2
    const radius = Math.sqrt(Math.max(0, 1 - y * y))
    const theta = Math.PI * (3 - Math.sqrt(5)) * index
    return [Math.cos(theta) * radius, y, Math.sin(theta) * radius] as const
})

const easeOrbMorph = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

function setDot(dot: SVGCircleElement, x: number, y: number, r: number, opacity: number) {
    dot.setAttribute('cx', x.toFixed(2))
    dot.setAttribute('cy', y.toFixed(2))
    dot.setAttribute('r', r.toFixed(2))
    dot.setAttribute('opacity', opacity.toFixed(2))
}

function renderStatic(dots: SVGCircleElement[]) {
    dots.forEach((dot, index) => {
        const target = B_TARGETS.get(index)
        const [x, y] = target ?? [10, 10]
        setDot(dot, x, y, 0.5, target ? 1 : 0)
    })
}

export function BerryOrbs({ className }: { className?: string }) {
    const groupRef = useRef<SVGGElement>(null)

    useEffect(() => {
        const dots = Array.from(groupRef.current?.querySelectorAll('circle') ?? [])
        const media = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
            ? window.matchMedia(REDUCED_MOTION_QUERY)
            : null
        const raf = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
            ? window.requestAnimationFrame.bind(window)
            : null
        const caf = typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function'
            ? window.cancelAnimationFrame.bind(window)
            : null
        let frameId = 0

        const frame = (now: number) => {
            const elapsed = Math.max(0, now - startedAt) % ORB_CYCLE_MS
            // 5s sphere → 1.296s gather → 0.864s hold → 0.792s scatter → 0.288s sphere.
            const morph =
                elapsed < 5000
                    ? 0
                    : elapsed < 6296
                        ? easeOrbMorph((elapsed - 5000) / 1296)
                        : elapsed < 7160
                            ? 1
                            : elapsed < 7952
                                ? 1 - easeOrbMorph((elapsed - 7160) / 792)
                                : 0
            const angle = (now / 2500) * Math.PI * 2
            const cos = Math.cos(angle)
            const sin = Math.sin(angle)
            dots.forEach((dot, index) => {
                const sphere = ORB_SPHERE[index]
                const target = B_TARGETS.get(index)
                if (!sphere) return
                const [sx, sy, sz] = sphere
                const orbX = 10 + 8.5 * (sx * cos + sz * sin)
                const orbY = 10 - 8.5 * sy
                const depth = (-sx * sin + sz * cos + 1) / 2
                const orbOpacity = index % 3 === 0 ? 0.35 + 0.6 * depth : 0
                const stagger =
                    morph === 0 || morph === 1
                        ? morph
                        : Math.max(0, Math.min(1, morph + (index / dots.length - 0.5) * 0.06))
                const [zx, zy] = target ?? [orbX, orbY]
                const dx = zx - orbX
                const dy = zy - orbY
                const length = Math.hypot(dx, dy) || 1
                const arc = Math.sin(Math.PI * stagger) * 0.45 * (index % 2 ? 1 : -1)
                setDot(
                    dot,
                    orbX + dx * stagger - (dy / length) * arc,
                    orbY + dy * stagger + (dx / length) * arc,
                    0.5,
                    orbOpacity + ((target ? 1 : 0) - orbOpacity) * stagger,
                )
            })
            frameId = raf ? raf(frame) : 0
        }

        let startedAt = typeof performance !== 'undefined' && typeof performance.now === 'function'
            ? performance.now()
            : 0
        const stop = () => {
            if (frameId && caf) caf(frameId)
            frameId = 0
        }
        const updateMotion = () => {
            stop()
            if (!raf || media?.matches) {
                renderStatic(dots)
                return
            }
            startedAt = typeof performance !== 'undefined' && typeof performance.now === 'function'
                ? performance.now()
                : 0
            frameId = raf(frame)
        }
        updateMotion()
        media?.addEventListener?.('change', updateMotion)
        return () => {
            stop()
            media?.removeEventListener?.('change', updateMotion)
        }
    }, [])

    return (
        <svg
            data-testid="working-orbs"
            aria-hidden="true"
            viewBox="0 0 20 20"
            className={`size-5 shrink-0 overflow-visible text-[var(--app-orb)] ${className ?? ''}`}
        >
            <g ref={groupRef} fill="currentColor" style={{ filter: 'drop-shadow(0 0 0.2px color-mix(in srgb, currentColor 25%, transparent))' }}>
                {ORB_SPHERE.map((_, index) => {
                    const target = B_TARGETS.get(index)
                    return (
                        <circle
                            key={index}
                            cx={target?.[0] ?? 10}
                            cy={target?.[1] ?? 10}
                            r={0.5}
                            opacity={target ? 1 : 0}
                        />
                    )
                })}
            </g>
        </svg>
    )
}
