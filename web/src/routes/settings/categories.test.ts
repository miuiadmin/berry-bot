import { describe, expect, it } from 'vitest'
import { getSettingsCategory, settingsCategories } from './categories'

describe('settings categories', () => {
    it('tells a page under another one from that page', () => {
        expect(getSettingsCategory('/settings/models')?.id).toBe('models')
        expect(getSettingsCategory('/settings/models/anything-else')?.id).toBe('models')
        expect(getSettingsCategory('/sessions')).toBeUndefined()
    })

    it('lists the model settings once, and keeps the order', () => {
        const ids = settingsCategories.map((category) => category.id)
        expect(ids).toEqual([
            'general', 'display', 'chat', 'shortcuts', 'voice', 'machines', 'health', 'models', 'storage', 'usage', 'about',
        ])
    })
})
