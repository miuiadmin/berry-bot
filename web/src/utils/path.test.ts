import { describe, expect, it } from 'vitest'
import { getPathDisplayName } from './path'

describe('getPathDisplayName', () => {
    it('keeps the final two segments for nested POSIX paths', () => {
        expect(getPathDisplayName('/home/user/coding/berry')).toBe('coding/berry')
    })

    it('supports Windows path separators', () => {
        expect(getPathDisplayName('C:\\Users\\Ananovo\\Downloads\\Agent\\Berry Bot')).toBe('Agent/Berry Bot')
    })

    it('keeps short paths and the fallback group unchanged', () => {
        expect(getPathDisplayName('berry')).toBe('berry')
        expect(getPathDisplayName('Other')).toBe('Other')
        expect(getPathDisplayName('')).toBe('')
    })
})
