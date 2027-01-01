// Effort levels Claude Code's `--effort` flag accepts, in ascending order.
// "auto"/null is Berry Bot's sentinel for omitting --effort (model default), not a level here.
export const CLAUDE_EFFORT_LABELS = {
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'XHigh',
    max: 'Max'
} as const

export type ClaudeEffortLevel = keyof typeof CLAUDE_EFFORT_LABELS
export const CLAUDE_EFFORT_LEVELS = Object.keys(CLAUDE_EFFORT_LABELS) as ClaudeEffortLevel[]

/**
 * 没有明确选择时的默认档位：**最高档**。
 *
 * 以前不选就是「不传」，等于把强度交给 agent 自己的默认（多数模型是中等甚至关闭思考），
 * 忘记选一次就悄悄降级。现在把「最高」写成协议里的约定，Web / Android / CLI 都从这里取。
 */
export const DEFAULT_CLAUDE_EFFORT: ClaudeEffortLevel = 'max'

/**
 * Single canonical ascending intensity order across every Berry agent & picker:
 *   default/auto (-1) → off/none (0) → minimal (1) → low (2) → medium (3)
 *   → high (4) → xhigh (5) → max (6) → ultra (7) → unknown (100).
 * `max` always sits strictly above `xhigh` and immediately below `ultra`.
 */
export const EFFORT_INTENSITY_RANK: Readonly<Record<string, number>> = {
    default: -1,
    auto: -1,
    off: 0,
    none: 0,
    disabled: 0,
    minimal: 1,
    min: 1,
    low: 2,
    medium: 3,
    med: 3,
    normal: 3,
    high: 4,
    xhigh: 5,
    extra_high: 5,
    'extra-high': 5,
    max: 6,
    maximum: 6,
    ultra: 7,
}

export function effortIntensityRank(value: string | null | undefined): number {
    if (value == null) return -1
    const normalized = value.trim().toLowerCase()
    if (!normalized) return -1
    return EFFORT_INTENSITY_RANK[normalized] ?? 100
}

/** Sort effort option rows strictly by canonical ascending intensity (preserving ties). */
export function sortEffortOptions<T extends { value: string | null }>(options: readonly T[]): T[] {
    return options
        .map((option, index) => ({
            option,
            index,
            rank: effortIntensityRank(option.value),
        }))
        .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index))
        .map((entry) => entry.option)
}

/** 按规范强度序返回档位表里的最高一档（不再盲取末项）；空表返回 null。 */
export function highestEffortLevel<T extends string>(levels: readonly T[] | null | undefined): T | null {
    if (!levels || levels.length === 0) return null
    let best: T | null = null
    let bestRank = Number.NEGATIVE_INFINITY
    for (const level of levels) {
        const rank = effortIntensityRank(level)
        const effectiveRank = rank === 100 ? -2 : rank
        if (best === null || effectiveRank >= bestRank) {
            best = level
            bestRank = effectiveRank
        }
    }
    return best
}

/**
 * Claude 模型支持的档位里的最高一档。
 *
 * `supported` 未给出（`null`/`undefined`，目录还没读到）→ 用全部已知档位，最高就是 `max`；
 * 明确给出但为空（这个模型没有档位）→ `null`，调用方不要补默认，否则会和「模型不支持就清回 auto」互相打架。
 */
export function highestClaudeEffort(supported?: readonly string[] | null): ClaudeEffortLevel | null {
    const levels = supported == null
        ? CLAUDE_EFFORT_LEVELS
        : CLAUDE_EFFORT_LEVELS.filter((level) => supported.includes(level))
    return highestEffortLevel(levels)
}
