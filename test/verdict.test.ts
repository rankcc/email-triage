import { describe, expect, it } from 'vitest'
import { readVerdict, VerdictError } from '../src/verdict'
import { config } from './fixtures'

const SHOWN = { subject: 'Your sign-in code', body: 'Your code is 482913. It expires in 10 minutes.' }

function answer(value: object): string {
    return JSON.stringify(value)
}

describe('readVerdict', () => {
    it('resolves the tag and keeps params that appear in the mail', () => {
        const verdict = readVerdict(answer({ reason: 'A sign-in code.', tag: 'otp', params: { code: '482913' } }), config(), SHOWN)
        expect(verdict.tag.name).toBe('otp')
        expect(verdict.params).toEqual({ code: '482913' })
        expect(verdict.reason).toBe('A sign-in code.')
        expect(verdict.dropped).toEqual([])
    })

    it('drops a param that is not in the mail word for word, and says so', () => {
        const verdict = readVerdict(answer({ reason: 'r', tag: 'otp', params: { code: '999999' } }), config(), SHOWN)
        expect(verdict.params).toEqual({})
        expect(verdict.dropped).toEqual(['code'])
    })

    it('trims a param before looking for it', () => {
        expect(readVerdict(answer({ reason: 'r', tag: 'otp', params: { code: ' 482913\n' } }), config(), SHOWN).params).toEqual({ code: '482913' })
    })

    it('leaves out params the model could not fill', () => {
        for (const code of [null, '', '  ']) {
            const verdict = readVerdict(answer({ reason: 'r', tag: 'otp', params: { code } }), config(), SHOWN)
            expect(verdict.params).toEqual({})
            expect(verdict.dropped).toEqual([])
        }
        expect(readVerdict(answer({ reason: 'r', tag: 'otp' }), config(), SHOWN).params).toEqual({})
    })

    it('reads only params the answer itself holds', () => {
        const source = config().tags
        const tag = { ...source[0]!, params: { constructor: { description: 'a value', verbatim: true } } }
        const verdict = readVerdict(answer({ reason: 'r', tag: 'otp', params: {} }), { ...config(), tags: [tag, ...source.slice(1)] }, SHOWN)
        expect(verdict.params).toEqual({})
        expect(verdict.dropped).toEqual([])
    })

    it('ignores params of tags it did not choose', () => {
        const verdict = readVerdict(answer({ reason: 'r', tag: 'ad', params: { code: '482913' } }), config(), SHOWN)
        expect(verdict.params).toEqual({})
    })

    it('tolerates a missing reason', () => {
        expect(readVerdict(answer({ tag: 'ad' }), config(), SHOWN).reason).toBe('')
    })

    it.each([
        ['not JSON', 'otp', 'the answer is not JSON'],
        ['not an object', '["otp"]', 'the answer is not a JSON object'],
        ['without a tag', answer({ reason: 'r' }), 'the answer has no tag'],
        ['with an unknown tag', answer({ tag: 'spam' }), 'the answer names an unknown tag'],
    ])('rejects an answer %s', (_, text, message) => {
        expect(() => readVerdict(text, config(), SHOWN)).toThrow(new VerdictError(message))
    })
})
