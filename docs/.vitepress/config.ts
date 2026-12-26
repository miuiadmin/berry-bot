import { defineConfig } from 'vitepress'

export default defineConfig({
  title: 'Berry Bot',
  description: 'Control your AI agents from anywhere',
  base: '/docs/',
  sitemap: process.env.BERRY_SITE_URL ? { hostname: new URL('/docs/', process.env.BERRY_SITE_URL).href } : undefined,
  // Developer notes for the native apps; linked from ios/ and android/ READMEs, not published.
  // `decisions/**` holds internal decision records, not user documentation.
  // `archive/**` holds pre-Rust (TS-era) historical docs kept for reference only, not published.
  srcExclude: ['native-chat-scrolling.md', 'native-chat-scroll-profile.md', 'performance/**', 'decisions/**', 'archive/**'],

  head: [
    ['link', { rel: 'icon', href: '/docs/favicon.ico' }],
  ],

  themeConfig: {
    logo: '/logo.svg',

    nav: [
      { text: 'Quick Start', link: '/guide/quick-start' },
      { text: 'Web App', link: '/guide/pwa' }
    ],

    sidebar: [
      {
        text: 'Get Started',
        items: [
          { text: 'Quick Start', link: '/guide/quick-start' },
          { text: 'Installation', link: '/guide/installation' },
          { text: 'Authentication', link: '/guide/authentication' },
          { text: 'Native Apps', link: '/guide/native-apps' },
          { text: 'PWA', link: '/guide/pwa' }
        ]
      },
      {
        text: 'Guide',
        items: [
          { text: 'How it Works', link: '/guide/how-it-works' },
          { text: 'Session List', link: '/guide/session-list' },
          { text: 'Composer', link: '/guide/composer' },
          { text: 'Conversation History', link: '/guide/conversation-history' },
          { text: 'Import Local Sessions', link: '/guide/import-local-sessions' },
          { text: 'Peer Sessions', link: '/guide/peer-sessions' },
          { text: 'Bots', link: '/guide/bots' },
          { text: 'Session-attached jobs', link: '/guide/session-jobs' },
          { text: 'Usage & Quotas', link: '/guide/usage-and-quotas' },
          { text: 'Voice Assistant', link: '/guide/voice-assistant' },
          { text: 'Why Berry Bot', link: '/guide/why-berry-bot' },
          { text: 'FAQ', link: '/guide/faq' }
        ]
      },
      {
        text: 'Agents',
        items: [
          { text: 'Agents', link: '/guide/agents' },
          { text: 'Codex Shared Sessions', link: '/guide/codex-shared-sessions' }
        ]
      },
      {
        text: 'Advanced',
        items: [
          { text: 'CLI Reference', link: '/guide/cli-reference' },
          { text: 'Configuration', link: '/guide/configuration' },
          { text: 'Namespace', link: '/guide/namespace' },
          { text: 'Deployment', link: '/guide/deployment' },
          { text: 'Notifications', link: '/guide/notifications' }
        ]
      },
      {
        text: 'API',
        items: [
          { text: 'Native Companion Contract', link: '/api/native-companion-contract' },
          {
            text: 'Client contract',
            items: [
              { text: 'Overview', link: '/api/client-contract/' },
              { text: 'Auth', link: '/api/client-contract/auth' },
              { text: 'REST', link: '/api/client-contract/rest' },
              { text: 'SSE', link: '/api/client-contract/sse' },
              { text: 'Pagination', link: '/api/client-contract/pagination' },
              { text: 'Messages', link: '/api/client-contract/messages' },
              { text: 'Read state', link: '/api/client-contract/read-state' },
              { text: 'Errors', link: '/api/client-contract/errors' }
            ]
          }
        ]
      }
    ],

    socialLinks: [
      { icon: 'github', link: 'https://github.com/miuiadmin/berry-bot' }
    ],

    footer: {
      message: 'Released under the AGPL-3.0 License. · <a href="/docs/privacy.html">Privacy Policy</a>',
      copyright: 'Copyright © 2025-present'
    },

    search: {
      provider: 'local'
    }
  },

  vite: {
    server: {
      allowedHosts: true
    }
  }
})
