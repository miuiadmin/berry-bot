import { useMemo, useState } from 'react'
import { stripAnsiAndControls } from '@/components/assistant-ui/markdown-utils'
import { CodeBlock } from '@/components/CodeBlock'
import { useTranslation } from '@/lib/use-translation'
import { cn } from '@/lib/utils'

const CLI_TAG_PATTERN = '(?:local-command-[a-z-]+|command-(?:name|message|args))'
const CLI_TAG_CHECK_REGEX = new RegExp(`<${CLI_TAG_PATTERN}>`, 'i')
const CLI_TAG_REGEX_SOURCE = `<(${CLI_TAG_PATTERN})>([\\s\\S]*?)<\\/\\1>`
const BR_REGEX = /<br\s*\/?>/gi

const LABELS: Record<string, string> = {
    'command-name': 'terminal.commandName',
    'command-message': 'terminal.commandMessage',
    'command-args': 'terminal.commandArgs',
    'local-command-stdout': 'terminal.stdout',
    'local-command-stderr': 'terminal.stderr',
}
const COMMAND_NAME_REGEX = /<command-name>([\s\S]*?)<\/command-name>/i
const PREVIEW_LINE_THRESHOLD = 14
const PREVIEW_CHAR_THRESHOLD = 1600

export function hasCliOutputTags(text: string): boolean {
    return CLI_TAG_CHECK_REGEX.test(text)
}

function normalizeCliText(text: string): string {
    const withoutAnsi = stripAnsiAndControls(text)
    return withoutAnsi.replace(BR_REGEX, '\n')
}

function formatLabel(tag: string, t?: (key: string) => string): string {
    const normalized = tag.toLowerCase()
    if (LABELS[normalized]) {
        return t ? t(LABELS[normalized]) : LABELS[normalized]
    }
    return normalized.replace(/-/g, ' ')
}

function buildCliOutput(text: string, t?: (key: string) => string): string {
    const matches = Array.from(text.matchAll(new RegExp(CLI_TAG_REGEX_SOURCE, 'gi')))
    if (matches.length === 0) {
        return normalizeCliText(text)
    }

    const sections: string[] = []
    let lastIndex = 0

    for (const match of matches) {
        const startIndex = match.index ?? 0
        if (startIndex > lastIndex) {
            const before = normalizeCliText(text.slice(lastIndex, startIndex))
            if (before.trim().length > 0) {
                sections.push(before.trimEnd())
            }
        }

        const tagName = match[1] ?? ''
        const content = normalizeCliText(match[2] ?? '')
        const label = formatLabel(tagName, t)

        if (content.length > 0) {
            sections.push(`${label}:\n${content}`)
        } else {
            sections.push(`${label}:`)
        }

        lastIndex = startIndex + match[0].length
    }

    if (lastIndex < text.length) {
        const tail = normalizeCliText(text.slice(lastIndex))
        if (tail.trim().length > 0) {
            sections.push(tail.trimEnd())
        }
    }

    return sections.join('\n\n')
}

function shouldCollapsePreview(text: string): boolean {
    if (text.length > PREVIEW_CHAR_THRESHOLD) return true
    return text.split('\n').length > PREVIEW_LINE_THRESHOLD
}

function extractCommandName(text: string): string | null {
    const match = text.match(COMMAND_NAME_REGEX)
    if (!match) return null
    const normalized = normalizeCliText(match[1] ?? '')
    const firstLine = normalized.split('\n').find((line) => line.trim().length > 0)?.trim()
    return firstLine && firstLine.length > 0 ? firstLine : null
}

function CliIcon() {
    return (
        <svg className="h-4 w-4" viewBox="0 0 16 16" fill="none">
            <path d="M3 4.5l3 3-3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M8.5 10.5h4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
    )
}

export function CliOutputBlock(props: { text: string }) {
    const { t } = useTranslation()
    const [open, setOpen] = useState(false)
    const content = useMemo(() => buildCliOutput(props.text, t), [props.text, t])
    const commandName = useMemo(() => extractCommandName(props.text), [props.text])
    const isCollapsedPreview = useMemo(() => shouldCollapsePreview(content), [content])
    const title = commandName ?? t('terminal.commandName')

    return (
        <div data-testid="cli-output-block" className="min-w-0 w-full max-w-full">
            <button
                type="button"
                aria-expanded={open}
                onClick={() => setOpen((value) => !value)}
                className="summary-hover-text group/tool-row flex w-full min-w-0 items-center gap-2 rounded-md px-1 py-0.5 text-left text-sm transition-colors hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
            >
                <span className="flex h-4 w-4 shrink-0 items-center justify-center text-[var(--app-hint)] group-hover/tool-row:text-[var(--app-fg)] leading-none">
                    <CliIcon />
                </span>
                <span className="shrink-0 whitespace-nowrap text-sm text-[var(--app-hint)] group-hover/tool-row:text-[var(--app-fg)]">
                    {t('chat.toolCall.execute.ran')}
                </span>
                <span className="min-w-0 flex-1 truncate text-sm text-[var(--app-fg)]" title={title}>
                    {title}
                </span>
                <svg
                    aria-hidden="true"
                    viewBox="0 0 16 16"
                    fill="none"
                    data-state={open ? 'open' : 'closed'}
                    className={cn('h-4 w-4 shrink-0 text-[var(--app-hint)] opacity-0 transition-transform transition-opacity duration-200 group-hover/tool-row:opacity-100 group-focus-visible/tool-row:opacity-100', open ? 'rotate-90' : 'rotate-0')}
                >
                    <path d="M6 3l5 5-5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
            </button>
            {open ? (
                <div
                    data-testid="cli-output-detail"
                    data-zcode-stream-animate="true"
                    className="mt-1 ml-2 flex min-w-0 flex-col gap-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] px-3 pb-3 pt-2"
                >
                    <CodeBlock
                        code={content}
                        language="shellscript"
                        title={t('terminal.output')}
                        collapseLongContent={isCollapsedPreview}
                    />
                </div>
            ) : null}
        </div>
    )
}
