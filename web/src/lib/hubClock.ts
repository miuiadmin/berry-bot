/**
 * The response header that carries the hub clock of the answer it rides on.
 *
 * Defined on the hub as `HUB_CLOCK_HEADER` (`hub/src/web/listJobState.ts`),
 * emitted by `hubClockHeaders(now)` on `GET /sessions`, `GET /bootstrap` and
 * both shapes of `GET|POST /sessions/content-search` — and exposed to this
 * origin by the hub's CORS `exposeHeaders`. The literal is repeated rather than
 * imported because `web` does not depend on `hub/src`; `hubClock.test.ts` pins
 * the string, so a rename cannot land on one side only.
 *
 * Why a header at all: those answers are conditional (`ETag` + `304`), and a
 * `304` has **no body** — so `serverTime`, the field the payload carries for
 * the same purpose, is missing on exactly the answers a polling client gets
 * most often. A client that sampled bodies only would keep ageing the hub's
 * job verdicts from the last full body it happened to see.
 */
export const HUB_CLOCK_HEADER = 'X-Berry-Server-Time'

/**
 * The hub's epoch milliseconds in a `HUB_CLOCK_HEADER` value, or `undefined`
 * when there is nothing to sample: absent, empty, non-numeric, fractional,
 * negative — and `0`, which no hub clock ever reads.
 *
 * `undefined` is not a sample: a caller that treats an unreadable header as
 * `0` (or as `NaN`, which `HubClock.observe` ignores but `now()` would hand
 * out) would move the hub's clock into the past and freeze every verdict
 * measured on it. Refusing is the only safe reading.
 */
export function parseHubClockHeader(value: string | null | undefined): number | undefined {
    if (value === null || value === undefined) return undefined
    const trimmed = value.trim()
    // Digits only: `Number()` would take '1e3', ' 12 ', '0x10' and '1.5' too.
    if (!/^\d+$/.test(trimmed)) return undefined
    const epoch = Number(trimmed)
    if (!Number.isSafeInteger(epoch) || epoch <= 0) return undefined
    return epoch
}

/** Heartbeat timestamps belong to the Hub, not the phone's wall clock. */
export class HubClock {
    private order = 0
    private sample: { epoch: number; received: number; order: number } | undefined
    beginSample(): number { return ++this.order }
    // REST reservations are ordered by request start. Each ordered SSE heartbeat
    // is a fresh observation, even if NTP moved the Hub wall clock backwards.
    observe(epoch: number, order = this.beginSample()): void {
        if (Number.isFinite(epoch) && (!this.sample || order >= this.sample.order)) {
            this.sample = { epoch, received: performance.now(), order }
        }
    }
    now(): number {
        return this.sample ? this.sample.epoch + performance.now() - this.sample.received : Date.now()
    }

    /**
     * The hub's clock, or `undefined` when this client has not heard from it yet.
     *
     * `now()` above falls back to the device wall clock, which is right for *ages*
     * ("3m ago" has to be printed even before the first answer) and wrong for every
     * *claim*: aging `attachedJobLiveUntil` against a laptop that is minutes off is
     * how a live meter became a zombie in one direction and a dead one kept pulsing
     * in the other. So: ages read `now()`, claims read this and stay silent when it
     * is `undefined` (v29.271 on iOS and Android, this is the third client).
     */
    nowOrNull(): number | undefined {
        return this.sample ? this.sample.epoch + performance.now() - this.sample.received : undefined
    }
}
