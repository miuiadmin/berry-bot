import { describe, expect, it } from 'vitest'
import { catalogModelValue } from './catalogResume'

describe('a stored model value that names a model of the hub\'s catalog', () => {
    it('Claude Code: the gateway\'s id before a colon', () => {
        expect(catalogModelValue('claude', 'src_bbbbbbbb:made-up-model')).toEqual({ agent: 'claude', sourceId: 'src_bbbbbbbb', model: 'made-up-model', stored: 'src_bbbbbbbb:made-up-model' })
        expect(catalogModelValue('claude', 'src_bbbbbbbb:made-up-model[1m]')).toEqual({ agent: 'claude', sourceId: 'src_bbbbbbbb', model: 'made-up-model[1m]', stored: 'src_bbbbbbbb:made-up-model[1m]' })
    })

    it('dsh: the pair whose route is one of the catalog\'s', () => {
        expect(catalogModelValue('dsh', '["berry-bbbbbbbb","m1"]')).toEqual({ agent: 'dsh', sourceId: 'src_bbbbbbbb', model: 'm1', stored: '["berry-bbbbbbbb","m1"]' })
    })

    it('anything else is this machine\'s own or nothing to resume on', () => {
        expect(catalogModelValue('claude', 'made-up-model')).toBeNull()
        expect(catalogModelValue('claude', 'opus[1m]')).toBeNull()
        expect(catalogModelValue('claude', 'src_bbbbbbbb:')).toBeNull()
        expect(catalogModelValue('dsh', '["deepseek-official","m1"]')).toBeNull()
        expect(catalogModelValue('dsh', '["berry-BBBBBBBB","m1"]')).toBeNull()
        expect(catalogModelValue('dsh', 'not a pair')).toBeNull()
        expect(catalogModelValue('codex', 'src_bbbbbbbb:made-up-model')).toBeNull()
        expect(catalogModelValue('claude', null)).toBeNull()
        expect(catalogModelValue('claude', undefined)).toBeNull()
        expect(catalogModelValue('claude', '')).toBeNull()
    })
})
