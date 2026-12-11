import { describe, expect, it } from 'vitest'
import { parseConfig } from '../src/config'
import example from '../email-triage.example.toml?raw'

// A deployment copies its own config in before testing and deploying; without one there is
// nothing to check
const deployment = import.meta.glob<string>('../email-triage.toml', { query: '?raw', import: 'default', eager: true })

describe('config files', () => {
    it('the example is valid', () => {
        expect(() => parseConfig(example)).not.toThrow()
    })

    // The trial run its comments describe
    it('the example is valid with only the inbox in every tag', () => {
        const trial = example.replaceAll(/^actions = .*$/gm, 'actions = ["inbox"]')
        const { tags } = parseConfig(trial)
        expect(tags.map((tag) => tag.actions.map((action) => action.name))).toEqual([['inbox'], ['inbox'], ['inbox']])
    })

    it.skipIf(Object.keys(deployment).length === 0)("the deployment's email-triage.toml is valid", () => {
        for (const source of Object.values(deployment)) expect(() => parseConfig(source)).not.toThrow()
    })
})
