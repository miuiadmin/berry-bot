import type { ReactNode } from 'react'

type IconProps = { className?: string }

function ZIcon({ children, className }: { children: ReactNode; className?: string }) {
    return (
        <svg
            className={className ?? 'h-4 w-4'}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.5}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
        >
            {children}
        </svg>
    )
}

export function ChevronDownIcon(props: IconProps) {
    return <ZIcon {...props}><path d="m6 9 6 6 6-6" /></ZIcon>
}

export function ShieldCheckIcon(props: IconProps) {
    return (
        <ZIcon {...props}>
            <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
            <path d="m9 12 2 2 4-4" />
        </ZIcon>
    )
}

export function ShieldAlertIcon(props: IconProps) {
    return (
        <ZIcon {...props}>
            <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
            <path d="M12 8v4" />
            <path d="M12 16h.01" />
        </ZIcon>
    )
}

export function NotepadTextIcon(props: IconProps) {
    return (
        <ZIcon {...props}>
            <path d="M8 2v4M12 2v4M16 2v4" />
            <rect x="4" y="4" width="16" height="18" rx="2" />
            <path d="M8 10h8M8 14h8M8 18h5" />
        </ZIcon>
    )
}

export function PaperclipIcon(props: IconProps) {
    return <ZIcon {...props}><path d="m21.44 11.05-8.49 8.49a5.5 5.5 0 0 1-7.78-7.78l8.49-8.49a3.5 3.5 0 0 1 4.95 4.95l-8.49 8.49a1.5 1.5 0 0 1-2.12-2.12l7.78-7.78" /></ZIcon>
}

export function StickyNoteIcon(props: IconProps) {
    return (
        <ZIcon {...props}>
            <path d="M16 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8Z" />
            <path d="M15 3v4a2 2 0 0 0 2 2h4" />
        </ZIcon>
    )
}

export function MicIcon(props: IconProps) {
    return (
        <ZIcon {...props}>
            <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
            <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
            <path d="M12 19v3" />
        </ZIcon>
    )
}

export function ExpandIcon(props: IconProps) {
    return <ZIcon {...props}><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" /></ZIcon>
}

export function FolderOpenIcon(props: IconProps) {
    return (
        <ZIcon {...props}>
            <path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" />
        </ZIcon>
    )
}

export function SquareIcon(props: IconProps) {
    return <ZIcon {...props}><rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor" stroke="none" /></ZIcon>
}

export function ArrowUpIcon(props: IconProps) {
    return <ZIcon {...props}><path d="m5 12 7-7 7 7M12 19V5" /></ZIcon>
}

export function BrainIcon(props: IconProps) {
    return (
        <ZIcon {...props}>
            <path d="M12 5a3 3 0 0 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z" />
            <path d="M12 5a3 3 0 0 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z" />
            <path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4" />
        </ZIcon>
    )
}

export function GlobeIcon(props: IconProps) {
    return (
        <ZIcon {...props}>
            <circle cx="12" cy="12" r="10" />
            <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" />
            <path d="M2 12h20" />
        </ZIcon>
    )
}

export function FileTextIcon(props: IconProps) {
    return (
        <ZIcon {...props}>
            <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
            <path d="M14 2v4a2 2 0 0 0 2 2h4M10 9H8M16 13H8M16 17H8" />
        </ZIcon>
    )
}

export function GitCompareIcon(props: IconProps) {
    return (
        <ZIcon {...props}>
            <circle cx="6" cy="6" r="2" />
            <circle cx="18" cy="18" r="2" />
            <path d="M6 8v6a4 4 0 0 0 4 4h6M18 16V10a4 4 0 0 0-4-4H8" />
            <path d="m10 4-2 2 2 2M14 20l2-2-2-2" />
        </ZIcon>
    )
}
