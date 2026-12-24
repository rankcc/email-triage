import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

// The tests that ask a real model: test/live/triage.test.ts says what each setting does.
// Tests run in workerd, which sees none of this process's environment, so the settings go in
// as bindings. A key can also come from .dev.vars, which wrangler reads into the bindings itself.
const NAMES = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'LIVE_PROVIDER', 'LIVE_MODEL', 'LIVE_EFFORT']
// An unset workflow input arrives as an empty string
const bindings = Object.fromEntries(NAMES.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])))

export default defineConfig({
    plugins: [cloudflareTest({ wrangler: { configPath: './wrangler.jsonc' }, miniflare: { bindings } })],
    test: {
        include: ['test/live/*.test.ts'],
        // The model has 60 seconds an attempt, and OpenAI gets a second attempt
        testTimeout: 150_000,
    },
})
