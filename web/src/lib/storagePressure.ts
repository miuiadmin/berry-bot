/**
 * Who can give localStorage back when it is full.
 *
 * The conversation cache is the one thing the app keeps there that is worth megabytes and worth nothing once
 * dropped, so it is what makes room. This stands apart from the stores that ask for room, so that the read marks
 * do not have to know about message windows.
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
