import { describe, expect, it } from 'vitest'
import { parseConfig } from '../src/config'
import example from '../email-triage.example.toml?raw'

// A deployment copies its own config in before testing and deploying; without one there is
// nothing to check
const deployment = import.meta.glob<string>('../email-triage.toml', { query: '?raw', import: 'default', eager: true })

describe('config files', () => {
    it('the example is valid and starts by only labelling mail', () => {
        expect(parseConfig(example).mode).toBe('tag')
    })

    it.skipIf(Object.keys(deployment).length === 0)("the deployment's email-triage.toml is valid", () => {
        for (const source of Object.values(deployment)) expect(() => parseConfig(source)).not.toThrow()
    })
})
