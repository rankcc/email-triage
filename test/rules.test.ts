import { describe, expect, it } from 'vitest'
import { matchRule, matchesPattern } from '../src/rules'
import { config, TOML } from './fixtures'

describe('matchesPattern', () => {
    it.each([
        ['notifications@github.com', 'notifications@github.com', true],
        ['notifications@github.com', 'noreply@github.com', false],
        ['notifications@github.com', 'notifications@github.com.example', false],
        ['*@github.com', 'notifications@github.com', true],
        ['*@github.com', 'someone@mail.github.com', false],
        ['*@*.github.com', 'someone@mail.github.com', true],
        ['*@*.github.com', 'someone@github.com', false],
        ['*run failed*', '[acme/site] run failed: deploy', true],
        ['*run failed*', 'run failed', true],
        ['[acme/*] * failed*', '[acme/site] deploy failed at step 2', true],
        ['[acme/*] * failed*', '[other/site] deploy failed', false],
        // Each part needs its own characters
        ['a*a', 'a', false],
        ['a*a', 'aa', true],
        ['ab*bc', 'abc', false],
        // The first place a part fits is not always the one that lets the rest fit
        ['*ab*ab', 'abab', true],
        ['a*b*c', 'a-b-b-c', true],
        ['a*b*c', 'a-c-b', false],
    ])('%j against %j is %s', (pattern, text, expected) => {
        expect(matchesPattern(pattern, text)).toBe(expected)
    })

    it('stays quick on a pattern and a text that would make a backtracking matcher crawl', () => {
        const started = performance.now()
        expect(matchesPattern(`${'a*'.repeat(30)}b`, 'a'.repeat(5000))).toBe(false)
        expect(performance.now() - started).toBeLessThan(200)
    })
})

const RULES = `${TOML}
[[rules]]
name = "ci"
from = "notifications@github.com"
subject = "*run failed*"
tag = "ad"

[[rules]]
name = "github"
from = "notifications@github.com"
tag = "important"

[[rules]]
name = "digest"
subject = "weekly digest*"
tag = "ad"
`

describe('matchRule', () => {
    const { rules } = config(RULES)

    it('takes the first rule whose conditions all hold', () => {
        expect(matchRule(rules, { from: 'notifications@github.com', subject: '[acme/site] Run failed: deploy' })?.name).toBe('ci')
        expect(matchRule(rules, { from: 'notifications@github.com', subject: 'Re: [acme/site] Fix the build (PR #7)' })?.name).toBe('github')
        expect(matchRule(rules, { from: 'news@example.org', subject: 'Weekly digest: 12 new posts' })?.name).toBe('digest')
    })

    it('matches nothing when one condition of a rule fails', () => {
        expect(matchRule(rules, { from: 'noreply@github.com', subject: 'Run failed' })).toBeUndefined()
    })

    it('ignores case in the address and the subject', () => {
        expect(matchRule(rules, { from: 'Notifications@GitHub.com', subject: 'RUN FAILED' })?.name).toBe('ci')
    })

    it('reads a subject as one line', () => {
        expect(matchRule(rules, { from: 'a@example.org', subject: ' Weekly\r\n digest\tfor you ' })?.name).toBe('digest')
    })

    it('matches no rule on the sender when the mail names none', () => {
        expect(matchRule(rules, { from: '', subject: 'Hello' })).toBeUndefined()
    })

    it('matches nothing without rules', () => {
        expect(matchRule(config().rules, { from: 'notifications@github.com', subject: 'Run failed' })).toBeUndefined()
    })
})
