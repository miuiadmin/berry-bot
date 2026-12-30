/**
 * Who can give localStorage back when it is full.
 *
 * The conversation cache is the one thing the app keeps there that is worth megabytes and worth nothing once
 * dropped, so it is what makes room. So are the session rows an earlier client core wrote there and nothing
 * reads any more (core-bridge/clientStorage) — a full store is not always of this build's making. This stands
 * apart from the stores that ask for room — the read marks, the send outbox — so that they do not have to know
 * what is kept there.
 */
type Reliever = () => boolean
const relievers: Reliever[] = []

/** Returns what takes the reliever back out again. */
export function onStoragePressure(reliever: Reliever): () => void {
    relievers.push(reliever)
    return () => {
        const index = relievers.lastIndexOf(reliever)
        if (index !== -1) relievers.splice(index, 1)
    }
}

/** Asks each in turn until one gives something back. Says whether anything did. */
export function relieveStoragePressure(): boolean {
    for (const reliever of [...relievers]) {
        try {
            if (reliever()) return true
        } catch {
            // One that cannot give room now does not stop the others.
        }
    }
    return false
}
