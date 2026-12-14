import { describe, expect, it } from 'vitest'
import { getSessionModelLabel } from './sessionModelLabel'

describe('getSessionModelLabel', () => {
    it('prefers the explicit session model', () => {
        expect(getSessionModelLabel({ model: 'gpt-5.4' })).toEqual({
            key: 'session.item.model',
            value: 'gpt-5.4'
        })
    })

    it('renders friendly labels for known Claude aliases', () => {
        expect(getSessionModelLabel({ model: 'opus' })).toEqual({
            key: 'session.item.model',
            value: 'Opus'
        })
    })

    it('returns null when no model is available', () => {
        expect(getSessionModelLabel({})).toBeNull()
    })

    // A dsh session stores its model as dsh's own (route, model) pair, and a
    // Claude session sits on a catalog value (`src_…:model`) until its process
    // claims it. The header and the share page show the model, not the encoding.
    it('shows the model of a dsh value, whichever route it is mounted under', () => {
        expect(getSessionModelLabel({ model: '["berry-0a1b2c3d","made-up-model"]' })?.value).toBe('made-up-model')
        expect(getSessionModelLabel({ model: '["deepseek-official","made-up-model"]' })?.value).toBe('made-up-model')
    })

    it('shows the model of a catalog value, without the source id in front of it', () => {
        expect(getSessionModelLabel({ model: 'src_0a1b2c3d:made-up-model' })?.value).toBe('made-up-model')
        // A known alias behind the prefix gets its label, as a bare alias does.
        expect(getSessionModelLabel({ model: 'src_0a1b2c3d:opus' })?.value).toBe('Opus')
    })

    it('leaves an ordinary model id as it is', () => {
        expect(getSessionModelLabel({ model: 'made-up-model[1m]' })).toEqual({
            key: 'session.item.model',
            value: 'made-up-model[1m]'
        })
    })

    it('shows a value that only looks like an encoding as it is', () => {
        // Not a pair, not a source id: nothing to take apart.
        expect(getSessionModelLabel({ model: '["only-one"]' })?.value).toBe('["only-one"]')
        expect(getSessionModelLabel({ model: 'src_NOTANID:made-up-model' })?.value).toBe('src_NOTANID:made-up-model')
        expect(getSessionModelLabel({ model: 'src_0a1b2c3d:' })?.value).toBe('src_0a1b2c3d:')
    })
})
