import { defineConfig, normalizePath, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import { readFileSync, readdirSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { resolve } from 'node:path'
import { shareTargetPathnameFromBase } from './src/lib/sharePath'

function spaFallback(): Plugin {
    return {
        name: 'spa-fallback',
        configureServer(server) {
            server.middlewares.use((req, _res, next) => {
                const url = (req.url ?? '').split('?')[0]
                if (url === '/' || url === '' || url.includes('.') || url.startsWith('/@') || url.startsWith('/api') || url.startsWith('/ws/') || url === '/health' || url.startsWith('/health?') || url.startsWith('/src/')) {
                    next()
                    return
                }
                req.url = '/index.html'
                next()
            })
        }
    }
}

const base = process.env.VITE_BASE_URL || '/'
const shareAction = shareTargetPathnameFromBase(base)
// Rust Berry hub: `/api/v1`, `/ws/v1` and `/health` are proxied here.
// Override with VITE_CORE_HUB_URL when tunnelling.
// Dev proxy target is separate from the browser-visible VITE_CORE_HUB_URL
// (which config.ts treats as the hub origin); default same-origin proxy.
const coreHubTarget =
    process.env.VITE_CORE_HUB_PROXY || process.env.VITE_CORE_HUB_URL || 'http://127.0.0.1:8787'
const appVersion = readAppVersion()
const webBuildStamp = resolveWebBuildStamp(appVersion)

function resolveWebBuildStamp(version: string) {
    const runGit = (cmd: string): string => {
        try {
            return execSync(cmd, { cwd: resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'ignore'] })
                .toString('utf8')
                .trim()
        } catch {
            return ''
        }
    }
    const envNum = process.env.BERRY_BUILD_NUMBER?.trim()
    const rawNum = envNum || runGit('git rev-list --count HEAD')
    const parsedNum = rawNum ? Number.parseInt(rawNum, 10) : Number.NaN
    const buildNumber = Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum : undefined
    const envSha = process.env.BERRY_BUILD_GIT_SHA?.trim() || process.env.BERRY_BUILD_LABEL?.trim()
    const gitSha = envSha || runGit('git rev-parse --short HEAD') || undefined
    const builtAt = process.env.BERRY_BUILD_DATE?.trim() || undefined
    const channel = process.env.BERRY_BUILD_CHANNEL?.trim() || (buildNumber ? 'prod' : 'dev')
    return {
        version,
        ...(buildNumber !== undefined ? { buildNumber } : {}),
        ...(gitSha ? { gitSha } : {}),
        ...(builtAt ? { builtAt } : {}),
        channel,
        target: 'web',
    }
}

function emitVersionJson(): Plugin {
    return {
        name: 'emit-version-json',
        apply: 'build',
        generateBundle() {
            const payload = {
                ...webBuildStamp,
                builtAt: webBuildStamp.builtAt ?? new Date().toISOString(),
            }
            this.emitFile({
                type: 'asset',
                fileName: 'version.json',
                source: `${JSON.stringify(payload, null, 2)}\n`,
            })
        },
    }
}

function readAppVersion(): string {
    const cargoTomlPath = resolve(__dirname, '../rust/Cargo.toml')
    const cargoToml = readFileSync(cargoTomlPath, 'utf8')
    const match = cargoToml.match(/\[workspace\.package\][\s\S]*?^version\s*=\s*["']([^"']+)["']/m)

    if (!match) {
        throw new Error(`Could not read workspace.package.version from ${cargoTomlPath}`)
    }

    return match[1]
}

function getVendorChunkName(id: string): string | undefined {
    if (!id.includes('/node_modules/')) {
        return undefined
    }

    const grammar = id.match(/\/node_modules\/@shikijs\/(?:langs|themes)\/dist\/([^/]+)\.mjs$/)
    if (grammar) return `shiki-${grammar[1]}`

    // Keep the React runtime in its own eager chunk: any manual chunk rule
    // that claims a package react also depends on (assistant-ui did) makes
    // rollup merge react INTO that feature chunk, which then becomes part of
    // the entry preload closure. A dedicated react chunk keeps the eager set
    // to exactly {entry, vendor-react, vendor-ui}.
    if (
        id.includes('/node_modules/react/')
        || id.includes('/node_modules/react-dom/')
        || id.includes('/node_modules/scheduler/')
    ) {
        return 'vendor-react'
    }

    // Shared UI primitives (radix, cva/clsx/tailwind-merge) are used
    // by both the entry (SessionList dialogs/buttons) and the lazy
    // assistant-ui chunk; without their own group rollup merges them into
    // vendor-assistant, dragging that whole chunk into the entry preload.
    // qrcode is dynamically imported on demand inside NativeAppPromo and stays
    // out of vendor-ui so it never ships on first paint.
    if (
        id.includes('/node_modules/@radix-ui/')
        || id.includes('/node_modules/class-variance-authority/')
        || id.includes('/node_modules/clsx/')
        || id.includes('/node_modules/tailwind-merge/')
    ) {
        return 'vendor-ui'
    }

    if (id.includes('/node_modules/@xterm/')) {
        return 'vendor-terminal'
    }

    // W2-03/W3-02: the router + query runtime is a stable vendor chunk. Keeping
    // it out of the entry file lets the entry stay within the 350 KiB gate
    // without changing the eager preload closure (the chunk is still imported
    // synchronously from the entry).
    if (id.includes('/node_modules/@tanstack/')) {
        return 'vendor-tanstack'
    }

    // NOTE: @assistant-ui used to be pinned to a manual 'vendor-assistant'
    // chunk. With route-level splitting that pin backfired twice: rollup
    // merges every module shared with a manual chunk INTO that chunk (react
    // and radix included), and the chunk-level CJS interop helper its remark
    // modules host made the entry statically depend on the whole markdown
    // stack. Left unclaimed, assistant-ui/markdown land in the lazy shared
    // chunks rollup auto-creates for the chat surface (MarkdownRenderer-*).

    return undefined
}

// Research prototype C (perf/exp-render-firstframe), item 4.
//
// @assistant-ui/react's viewport ref (`useSizeHandle`, used by
// `ThreadPrimitive.Viewport` and `.ViewportFooter`) measures the element
// synchronously while React attaches the ref:
//
//     ro.observe(el);
//     updateHeight();          // reads el.clientHeight
//
// The ref is attached in the layout phase of the commit that just inserted
// every message row, so that read is what forced the first full style + layout
// of the thread (render.md §3.2; 0.7~0.9 s on a 60k-node session under the
// study's CPU throttle). In this version nothing reads the stored height back
// (the `height.viewport` / `height.inset` fields of the thread viewport store
// have no consumer in @assistant-ui/react 0.15.21, core 0.3.20, store 0.3.14
// or web/src), and the ResizeObserver installed on the line above reports the
// real height in the same frame anyway (after layout, before paint).
//
// This plugin rewrites that one module at build time — node_modules is left
// untouched — to take the first measurement in the next animation frame
// instead of in the commit. It fails the build loudly if the module no longer
// looks the way it expects, so an upstream change cannot silently drop the
// patch.
//
// Measured caveat (README §4.4): on its own this does not shorten the first
// frame. The thread has to be laid out once before it can be painted, and on
// the session-open path the next layout read of the same commit (HappyThread's
// scrollbar-gutter measurement) simply performs that layout instead. What the
// patch buys is that a library-internal ref no longer forces a layout of a
// half-committed thread, and that the commit's cost no longer depends on
// which reader comes first.
//
// Scope: the production build (verified) and any module the dev server
// transforms itself — dependency pre-bundling was not checked. vitest
// externalizes node_modules, so unit tests run the original module.
function deferAssistantUiViewportSizeRead(): Plugin {
    const target = normalizePath('@assistant-ui/react/dist/utils/hooks/useSizeHandle.js')
    const eager = '\t\t\tro.observe(el);\n\t\t\tupdateHeight();\n\t\t\treturn () => {\n\t\t\t\tro.disconnect();\n'
    const deferred = '\t\t\tro.observe(el);\n\t\t\tconst firstMeasure = requestAnimationFrame(updateHeight);\n\t\t\treturn () => {\n\t\t\t\tcancelAnimationFrame(firstMeasure);\n\t\t\t\tro.disconnect();\n'
    return {
        name: 'defer-assistant-ui-viewport-size-read',
        enforce: 'pre',
        transform(code, id) {
            if (!normalizePath(id).endsWith(target)) return null
            if (code.split(eager).length !== 2) {
                this.error(`${target}: expected exactly one eager updateHeight() call after ro.observe(el); refusing to build with an unpatched viewport size read`)
            }
            return { code: code.replace(eager, deferred), map: null }
        },
    }
}

function copyKaTeXFonts(): Plugin {
    return {
        name: 'copy-katex-fonts',
        apply: 'build',
        generateBundle() {
            const fontsDir = resolve(__dirname, 'node_modules/katex/dist/fonts')
            for (const fileName of readdirSync(fontsDir)) {
                if (!/\.(?:ttf|woff|woff2)$/i.test(fileName)) continue
                // NOTE: emitted under the ORIGINAL (non-content-hashed) names.
                // These are the only non-hashed files under assets/, so nginx
                // keeps bounding assets/fonts/ instead of applying immutable
                // caching. Hash these names here if that ever needs to change.
                this.emitFile({
                    type: 'asset',
                    fileName: `assets/fonts/${fileName}`,
                    source: readFileSync(resolve(fontsDir, fileName))
                })
            }
        }
    }
}

export default defineConfig({
    appType: 'spa',
    define: {
        __APP_VERSION__: JSON.stringify(appVersion),
        __WEB_BUILD__: JSON.stringify(webBuildStamp),
    },
    server: {
        host: true,
        proxy: (() => {
            const originHeaders = process.env.VITE_CORE_ORIGIN ? { Origin: process.env.VITE_CORE_ORIGIN } : undefined
            const core = (extra: Record<string, unknown> = {}) => ({ target: coreHubTarget, changeOrigin: true, ...(originHeaders ? { headers: originHeaders } : {}), ...extra })
            return {
                '/api/v1': core(),
                '/ws/v1': core({ ws: true }),
                '/health': core(),
                '/api': core()
            }
        })(),
    },
    plugins: [
        react(),
        spaFallback(),
        copyKaTeXFonts(),
        emitVersionJson(),
        deferAssistantUiViewportSizeRead(),
        VitePWA({
            // A new worker generation activates by itself (sw.ts) and brings its open
            // pages over — a page in view that is not being written in reloads, one that
            // is asks through the banner — so "prompt" only names who reloads that page:
            // the page. (The plugin's autoUpdate would reload every tab at once.)
            registerType: 'prompt',
            // Icons and favicon live in public/ and are already matched by
            // injectManifest.globPatterns below; disabling includeManifestIcons
            // and omitting includeAssets avoids writing all 12 icon entries twice
            // into self.__WB_MANIFEST.
            includeManifestIcons: false,
            strategies: 'injectManifest',
            srcDir: 'src',
            filename: 'sw.ts',
            manifest: {
                name: 'Berry Bot',
                short_name: 'Berry Bot',
                description: 'AI-powered development assistant',
                // An installed Android WebAPK stores theme_color once at install time and uses it
                // as a fixed toolbar color, so any value here pins the status bar to one appearance.
                // With none, Chrome falls back to white in light mode and black in dark mode. That
                // follows the Android system uiMode, not the in-app appearance setting, so the bar
                // and the app diverge while an appearance override is active. `undefined` is
                // explicit because the plugin fills in its own #42b883 default otherwise, and the
                // resulting "theme_color is missing" build warning is wrong: theme_color is
                // optional for installability.
                theme_color: undefined,
                // Splash background stays light; only the status bar needed to become adaptive.
                background_color: '#ffffff',
                display: 'standalone',
                orientation: 'portrait',
                scope: base,
                start_url: base,
                icons: [
                    {
                        src: 'pwa-16x16.png',
                        sizes: '16x16',
                        type: 'image/png',
                        purpose: 'any'
                    },
                    {
                        src: 'pwa-24x24.png',
                        sizes: '24x24',
                        type: 'image/png',
                        purpose: 'any'
                    },
                    {
                        src: 'pwa-32x32.png',
                        sizes: '32x32',
                        type: 'image/png',
                        purpose: 'any'
                    },
                    {
                        src: 'pwa-48x48.png',
                        sizes: '48x48',
                        type: 'image/png',
                        purpose: 'any'
                    },
                    {
                        src: 'pwa-64x64.png',
                        sizes: '64x64',
                        type: 'image/png',
                        purpose: 'any'
                    },
                    {
                        src: 'pwa-192x192.png',
                        sizes: '192x192',
                        type: 'image/png',
                        purpose: 'any'
                    },
                    {
                        src: 'pwa-512x512.png',
                        sizes: '512x512',
                        type: 'image/png',
                        purpose: 'any'
                    },
                    {
                        src: 'pwa-maskable-192x192.png',
                        sizes: '192x192',
                        type: 'image/png',
                        purpose: 'maskable'
                    },
                    {
                        src: 'pwa-maskable-512x512.png',
                        sizes: '512x512',
                        type: 'image/png',
                        purpose: 'maskable'
                    }
                ],
                // Web Share Target — Android Chrome routes POSTs to /share
                // when the user picks Berry Bot in the system share sheet. The
                // service worker (`web/src/sw.ts`) intercepts POST /share,
                // stashes the multipart payload in IndexedDB, and 303-
                // redirects to /share?id=<transferId> for the SPA picker.
                // `*/*` is the broad fallback; explicit MIME prefixes stay
                // first because some Chrome versions only honor declared
                // prefixes when surfacing in the share sheet.
                share_target: {
                    action: shareAction,
                    method: 'POST',
                    enctype: 'multipart/form-data',
                    params: {
                        title: 'title',
                        text: 'text',
                        url: 'url',
                        files: [
                            {
                                name: 'files',
                                accept: [
                                    'image/*',
                                    'application/pdf',
                                    'text/*',
                                    'application/json',
                                    'application/zip',
                                    '*/*'
                                ]
                            }
                        ]
                    }
                }
            },
            injectManifest: {
                // Exclude legacy `.woff` fonts and lazy KaTeX `.woff2` fonts (cached
                // via CacheFirst on first math render in src/sw.ts).
                // The wasm core (berry_client_wasm_bg-*.wasm, now ~3.3 MB) is NOT
                // precached: every shell update would otherwise make every phone
                // download it during SW install (blocking activation on weak links,
                // and exceeding Workbox's 2 MB default). It is content-hashed and
                // cached on first use by the runtime CacheFirst route in sw.ts.
                globPatterns: ['**/*.{js,css,html,ico,png,svg}'],
                // All precached assets under assets/ are content-hashed.
                dontCacheBustURLsMatching: /^assets\//,
                // Keep SW install lean on weak networks: exclude heavy on-demand
                // chunks (syntax grammars, Mermaid/Cytoscape/Wardley diagrams,
                // html2canvas, Voice SDK, Terminal/xterm, secondary locales,
                // KaTeX runtime/fonts, lazy SessionPage & modals) — all excluded
                // assets are cached via CacheFirst on first use in src/sw.ts.
                globIgnores: [
                    '**/shiki-*.js',
                    '**/vendor-voice-*.js',
                    '**/vendor-terminal-*.js',
                    '**/vendor-terminal-*.css',
                    '**/html2canvas*.js',
                    '**/mermaid*.js',
                    '**/cytoscape*.js',
                    '**/wardley*.js',
                    '**/cose-bilkent*.js',
                    '**/dagre*.js',
                    '**/elk*.js',
                    '**/graph-*.js',
                    '**/sankey*.js',
                    '**/treemap*.js',
                    '**/mindmap*.js',
                    '**/timeline*.js',
                    '**/xychart*.js',
                    '**/quadrant*.js',
                    '**/kanban*.js',
                    '**/packet*.js',
                    '**/radar*.js',
                    '**/journey*.js',
                    '**/requirement*.js',
                    '**/*Diagram*.js',
                    '**/diagram-*.js',
                    '**/chunk-*.js',
                    '**/arc-*.js',
                    '**/linear-*.js',
                    '**/ordinal-*.js',
                    '**/min-*.js',
                    '**/init-*.js',
                    '**/clone-*.js',
                    '**/channel-*.js',
                    '**/defaultLocale-*.js',
                    '**/_baseUniq-*.js',
                    '**/ru-*.js',
                    '**/ja-*.js',
                    '**/voice*.js',
                    '**/Voice*.js',
                    '**/RealtimeVoice*.js',
                    '**/QwenVoice*.js',
                    '**/GeminiLiveVoice*.js',
                    '**/audioPlayer*.js',
                    '**/useVoice*.js',
                    '**/terminal*.js',
                    '**/Terminal*.js',
                    '**/AgentTerminal*.js',
                    '**/QuickKeys*.js',
                    '**/useTerminalFontSize*.js',
                    '**/ShareTurn*.js',
                    '**/Mermaid*.js',
                    '**/MarkdownRenderer-*.js',
                    '**/SessionChat-*.js',
                    '**/SessionPage-*.js',
                    '**/SessionHeader-*.js',
                    '**/SessionDateRangePicker-*.js',
                    '**/ToolGroupCard-*.js',
                    '**/useConciseChatMode-*.js',
                    '**/message-window-store-*.js',
                    '**/toolGroups-*.js',
                    '**/normalize-*.js',
                    '**/presentation-*.js',
                    '**/useSendMessage-*.js',
                    '**/forkPreview-*.js',
                    '**/dictationSend-*.js',
                    '**/queued*.js',
                    '**/AbortedSessionReconciler-*.js',
                    '**/RealtimeSession-*.js',
                    '**/languages-*.js',
                    '**/schemas-*.js',
                    '**/apiTypes-*.js',
                    '**/bots-*.js',
                    '**/peerSpawnDefaults-*.js',
                    '**/ModelCatalogList-*.js',
                    '**/piModelGroups-*.js',
                    '**/grokModels-*.js',
                    '**/*Dialog-*.js',
                    '**/browser-*.js',
                    '**/modes-*.js',
                    '**/messages-*.js',
                    '**/composer-*.js',
                    '**/files-*.js',
                    '**/file-*.js',
                    '**/WorkspaceBrowser-*.js',
                    '**/Settings*.js',
                    '**/machines-*.js',
                    '**/models-*.js',
                    '**/storage-*.js',
                    '**/usage-*.js',
                    '**/display-*.js',
                    '**/general-*.js',
                    '**/chat-*.js',
                    '**/about-*.js',
                    '**/shortcuts-*.js',
                    '**/layout-*.js',
                    '**/katex*.woff',
                    '**/katex*.woff2',
                    '**/KaTeX_*.woff',
                    '**/KaTeX_*.woff2',
                    '**/katex*.js',
                    '**/rehype-katex*.js',
                    '**/qrcode*.js',
                ],
                // The SPA entry contains the complete multi-agent control surface.
                // Keep it available offline after adding Pi history import instead
                // of silently dropping the entry chunk from the PWA precache.
                maximumFileSizeToCacheInBytes: 3 * 1024 * 1024
            },
            devOptions: {
                enabled: true,
                // sw.ts binds index.html at evaluation time; an empty dev manifest aborts registration.
                navigateFallback: 'index.html',
                type: 'module'
            }
        })
    ],
    base,
    optimizeDeps: {
        // dev 下 VitePWA 会给每个页面注入 service worker 注册，而 sw.ts 里的
        // workbox 依赖要等 SW 真正注册后才被 Vite 发现，触发一次「optimized
        // dependencies changed → reloading」的整页刷新。这个刷新会打断当时
        // 正在跑的 e2e（表现为元素凭空消失）。提前声明即可在启动时一次预构建。
        include: [
            'workbox-precaching',
            'workbox-routing',
            'workbox-strategies',
            'workbox-expiration'
        ]
    },
    resolve: {
        // 单例 React 兜底：workspace 里个别依赖（如 @radix-ui/react-popover）
        // 没被链进 web/node_modules，只能从仓库根解析，于是拿到与应用代码
        // 不同的那份 react 实例。两份 React 同时存在会让带 hook 的第三方
        // 组件在渲染时抛 "Invalid hook call"，并连累整棵 React 树卸载。
        dedupe: ['react', 'react-dom'],
        alias: {
            '@': resolve(__dirname, 'src')
        }
    },
    build: {
        outDir: 'dist',
        emptyOutDir: true,
        rollupOptions: {
            output: {
                manualChunks(id) {
                    return getVendorChunkName(id)
                }
            }
        }
    }
})
