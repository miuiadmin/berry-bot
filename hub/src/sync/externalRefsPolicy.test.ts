import { describe, expect, it } from 'bun:test'
import { externalRefsInMetadataValid } from './externalRefsPolicy'

describe('externalRefsInMetadataValid', () => {
    it('accepts metadata without externalRefs', () => {
        expect(externalRefsInMetadataValid({ path: '/tmp' })).toBe(true)
    })

    it('rejects two primary GitHub PRs', () => {
        expect(externalRefsInMetadataValid({
            path: '/tmp',
            externalRefs: [
                {
                    kind: 'github_pr',
                    repo: 'miuiadmin/berry-bot',
                    number: 1,
                    url: 'https://github.com/miuiadmin/berry-bot/pull/1',
                    role: 'primary'
                },
                {
                    kind: 'github_pr',
                    repo: 'miuiadmin/berry-bot',
                    number: 2,
                    url: 'https://github.com/miuiadmin/berry-bot/pull/2',
                    role: 'primary'
                }
            ]
        })).toBe(false)
    })
})
