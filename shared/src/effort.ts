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

/** 升序档位表里的最高一档；空表返回 null（没有可选项时就不传）。 */
export function highestEffortLevel<T extends string>(levels: readonly T[] | null | undefined): T | null {
    if (!levels || levels.length === 0) return null
    return levels[levels.length - 1] ?? null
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
