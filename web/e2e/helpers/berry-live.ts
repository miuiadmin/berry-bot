import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Page } from '@playwright/test'

/** Existing live-run wrappers can migrate one variable at a time. */
export function berryEnv(key: string): string | undefined {
    return process.env[`BERRY_${key}`] ?? process.env[`HAPI_${key}`]
}

export function getBerryBaseUrl(): string {
    return (berryEnv('URL') ?? 'http://127.0.0.1:3006').replace(/\/$/, '')
}

export function getMermaidTestSessionId(): string {
    return process.env.SESSION_ID ?? 'a7370000-0000-4000-8000-000000000737'
}

export function readCliAccessToken(): string {
    const token = berryEnv('ACCESS_TOKEN')?.trim()
    if (token) return token
    const current = join(homedir(), '.berry-bot', 'settings.json')
    const settingsPath = berryEnv('SETTINGS_PATH')
        ?? (existsSync(current) ? current : join(homedir(), '.hapi', 'settings.json'))
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as { cliApiToken?: string }
    if (!settings.cliApiToken) {
        throw new Error(`Missing cliApiToken in ${settingsPath}`)
    }
    return settings.cliApiToken
}

export async function installBerryAuth(page: Page, baseUrl: string, accessToken: string) {
    await page.addInitScript(({ token, url }) => {
        localStorage.setItem(`hapi_access_token::${url}`, token)
    }, { token: accessToken, url: baseUrl })
}

export async function scrollChatToBottom(page: Page) {
    for (let i = 0; i < 24; i += 1) {
        const found = await page.locator('[data-mermaid-diagram][data-rendered="true"]').count()
        if (found > 0) break
        await page.evaluate(() => {
            const scrollers = [...document.querySelectorAll('*')].filter(
                (el) => el.scrollHeight > el.clientHeight + 80,
            )
            scrollers.sort((a, b) => b.scrollHeight - a.scrollHeight)
            const target = scrollers[0]
            if (target) target.scrollTop = target.scrollHeight
            window.scrollTo(0, document.body.scrollHeight)
        })
        await page.waitForTimeout(400)
    }
}

export type LiveLightboxMetrics = {
    inlineW: number
    inlineH: number
    lightboxW: number
    lightboxH: number
    hasShadowSvg: boolean
    shapeTotal: number
    coverage: number
}

export async function readLiveLightboxMetrics(page: Page): Promise<LiveLightboxMetrics> {
    return page.evaluate(() => {
        const inlineSvg = document.querySelector('[data-mermaid-diagram][data-rendered="true"] svg')
        const inlineBox = inlineSvg?.getBoundingClientRect()
        const host = document.querySelector('[data-mermaid-lightbox]')
        const lightboxSvg = host?.shadowRoot?.querySelector('svg')
        const lightboxBox = lightboxSvg?.getBoundingClientRect()
        const vw = window.visualViewport?.width ?? window.innerWidth
        const vh = window.visualViewport?.height ?? window.innerHeight
        const shapes =
            (lightboxSvg?.querySelectorAll('rect').length ?? 0)
            + (lightboxSvg?.querySelectorAll('path').length ?? 0)
            + (lightboxSvg?.querySelectorAll('line').length ?? 0)
        return {
            inlineW: inlineBox?.width ?? 0,
            inlineH: inlineBox?.height ?? 0,
            lightboxW: lightboxBox?.width ?? 0,
            lightboxH: lightboxBox?.height ?? 0,
            hasShadowSvg: Boolean(lightboxSvg),
            shapeTotal: shapes,
            coverage: Math.max((lightboxBox?.width ?? 0) / vw, (lightboxBox?.height ?? 0) / vh),
        }
    })
}
