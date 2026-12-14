import { useMemo } from 'react'

/**
 * The agent is working: a blue breathing dot and one word saying so — the word alone, no trailing ellipsis: the
 * breathing dot is what says "still going".
 *
 * It used to sit beside the composer, sharing one control with the green "online" light — two unrelated facts (is the
 * machine reachable, is the agent busy) stacked behind one dot whose colour changed meaning. It now belongs to the
 * reply it describes: the left of that message's actions, where its share button and timestamp already are, so the
 * light is next to the text it is about and the header keeps the connection light to itself.
 */
const VIBING_MESSAGES = [
    'Accomplishing', 'Actioning', 'Actualizing', 'Baking', 'Booping', 'Brewing',
    'Calculating', 'Cerebrating', 'Channelling', 'Churning', 'Clauding', 'Coalescing',
    'Cogitating', 'Computing', 'Combobulating', 'Concocting', 'Conjuring', 'Considering',
    'Contemplating', 'Cooking', 'Crafting', 'Creating', 'Crunching', 'Deciphering',
    'Deliberating', 'Determining', 'Discombobulating', 'Divining', 'Doing', 'Effecting',
    'Elucidating', 'Enchanting', 'Envisioning', 'Finagling', 'Flibbertigibbeting',
    'Forging', 'Forming', 'Frolicking', 'Generating', 'Germinating', 'Hatching',
    'Herding', 'Honking', 'Ideating', 'Imagining', 'Incubating', 'Inferring',
    'Manifesting', 'Marinating', 'Meandering', 'Moseying', 'Mulling', 'Mustering',
    'Musing', 'Noodling', 'Percolating', 'Perusing', 'Philosophising', 'Pontificating',
    'Pondering', 'Processing', 'Puttering', 'Puzzling', 'Reticulating', 'Ruminating',
    'Scheming', 'Schlepping', 'Shimmying', 'Simmering', 'Smooshing', 'Spelunking',
    'Spinning', 'Stewing', 'Sussing', 'Synthesizing', 'Thinking', 'Tinkering',
    'Transmuting', 'Unfurling', 'Unravelling', 'Vibing', 'Wandering', 'Whirring',
    'Wibbling', 'Wizarding', 'Working', 'Wrangling'
] as const

/** The word for this mount, picked once so a re-render does not reshuffle the sentence under the reader. */
export function useVibingLabel(): string {
    return useMemo(
        () => VIBING_MESSAGES[Math.floor(Math.random() * VIBING_MESSAGES.length)]!.toLowerCase(),
        []
    )
}

/** The blue breathing light: a pulsing dot and the word it stands for. */
export function ThinkingIndicator({ className }: { className?: string }) {
    const label = useVibingLabel()
    return (
        <span
            data-testid="thinking-indicator"
            className={`inline-flex shrink-0 items-center gap-1 ${className ?? ''}`}
            title={label}
        >
            <span
                aria-hidden="true"
                className="h-2 w-2 shrink-0 rounded-full bg-[#007AFF] animate-pulse"
            />
            <span className="whitespace-nowrap text-[10px] leading-none text-[#007AFF]">{label}</span>
        </span>
    )
}