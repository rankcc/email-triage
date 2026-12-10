import { describe, expect, it } from 'vitest'
import { readVerdict, VerdictError } from '../src/verdict'
import { config } from './fixtures'

function answer(value: object): string {
    return JSON.stringify(value)
}

describe('readVerdict', () => {
    it('resolves the tag and keeps its extracted params', () => {
        const verdict = readVerdict(answer({ reason: 'A sign-in code.', tag: 'otp', params: { code: '482913' } }), config())
        expect(verdict.tag.name).toBe('otp')
        expect(verdict.params).toEqual({ code: '482913' })
        expect(verdict.reason).toBe('A sign-in code.')
    })

    it('trims extracted strings', () => {
        expect(readVerdict(answer({ reason: 'r', tag: 'otp', params: { code: ' 482913\n' } }), config()).params).toEqual({ code: '482913' })
    })

    // A param fills webhook bodies, and the sender wrote the text it was taken from
    it('holds a param to one line', () => {
        const verdict = readVerdict(answer({ reason: 'r', tag: 'otp', params: { code: ' 48\r\n29\u0000\t13 ' } }), config())
        expect(verdict.params).toEqual({ code: '48 29 13' })
    })

    it('cuts a param at 2000 characters, long enough for a link, without splitting a character', () => {
        const long = readVerdict(answer({ reason: 'r', tag: 'otp', params: { code: 'x'.repeat(2500) } }), config())
        expect(long.params.code).toBe('x'.repeat(2000))
        const emoji = readVerdict(answer({ reason: 'r', tag: 'otp', params: { code: 'x'.repeat(1999) + '😀' } }), config())
        expect(emoji.params.code).toBe('x'.repeat(1999))
    })

    it('leaves out params the model could not fill', () => {
        for (const code of [null, '', '  ', 123]) {
            const verdict = readVerdict(answer({ reason: 'r', tag: 'otp', params: { code } }), config())
            expect(verdict.params).toEqual({})
        }
        expect(readVerdict(answer({ reason: 'r', tag: 'otp' }), config()).params).toEqual({})
    })

    it('reads only params the answer itself holds', () => {
        const source = config().tags
        const tag = { ...source[0]!, params: { constructor: 'a value' } }
        const verdict = readVerdict(answer({ reason: 'r', tag: 'otp', params: {} }), { ...config(), tags: [tag, ...source.slice(1)] })
        expect(verdict.params).toEqual({})
    })

    it('ignores params of tags it did not choose', () => {
        const verdict = readVerdict(answer({ reason: 'r', tag: 'ad', params: { code: '482913' } }), config())
        expect(verdict.params).toEqual({})
    })

    it('tolerates a missing reason', () => {
        expect(readVerdict(answer({ tag: 'ad' }), config()).reason).toBe('')
    })

    it.each([
        ['not JSON', 'otp', 'the answer is not JSON'],
        ['not an object', '["otp"]', 'the answer is not a JSON object'],
        ['without a tag', answer({ reason: 'r' }), 'the answer has no tag'],
        ['with an unknown tag', answer({ tag: 'spam' }), 'the answer names an unknown tag'],
    ])('rejects an answer %s', (_, text, message) => {
        expect(() => readVerdict(text, config())).toThrow(new VerdictError(message))
    })
})
