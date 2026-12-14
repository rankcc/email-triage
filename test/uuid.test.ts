import { describe, expect, it } from 'vitest'
import { uuidv7 } from '../src/uuid'

describe('uuidv7', () => {
    it('is a version 7 UUID that begins with the time in milliseconds', () => {
        expect(uuidv7(0x0193c8a17b2e)).toMatch(/^0193c8a1-7b2e-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    })

    it('sorts by time, and differs within one millisecond', () => {
        expect(uuidv7(1_000) < uuidv7(1_001)).toBe(true)
        expect(uuidv7(1_000)).not.toBe(uuidv7(1_000))
    })
})
