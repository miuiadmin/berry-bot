import { useEffect, useState } from 'react'

const MINUTE_TICK_MS = 60_000

export function useMinuteTick(enabled = true): number {
    const [tick, setTick] = useState(0)

    useEffect(() => {
        if (!enabled) return

        const timer = window.setInterval(() => {
            setTick((value) => value + 1)
        },MINUTE_TICK_MS)
        return () => window.clearInterval(timer)
    }, [enabled])

    return tick
}
