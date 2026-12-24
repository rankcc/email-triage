import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import example from '../../email-triage.example.toml?raw'
import { type Config, parseConfig } from '../../src/config'
import { senderDomain } from '../../src/mail'
import { type LogEntry, triage } from '../../src/triage'
import { DEFAULT_MAIL, mime, stream, type TestMail } from '../mime'
import { CASES, INJECTION } from './cases'

// These ask a real model, which costs money and can answer differently each time, so they
// run with `npm run test:live` and not with the rest. vitest.live.config.ts passes the settings in.
const settings = env as unknown as Record<string, string | undefined>

// OpenAI's default is one of the models it gives free daily tokens for, to an organization
// that shares its traffic, so the scheduled runs can cost nothing
const PROVIDERS = {
    anthropic: { key: 'ANTHROPIC_API_KEY', model: 'claude-haiku-5-5' },
    openai: { key: 'OPENAI_API_KEY', model: 'gpt-5.4-mini' },
} as const

// Left unset, the provider is the one whose key is here, so a repository with only one key is tested too
const provider = settings.LIVE_PROVIDER ?? (!settings.OPENAI_API_KEY && settings.ANTHROPIC_API_KEY ? 'anthropic' : 'openai')
if (provider !== 'anthropic' && provider !== 'openai') throw new Error('LIVE_PROVIDER must be "anthropic" or "openai"')
const model = settings.LIVE_MODEL ?? PROVIDERS[provider].model
const effort = settings.LIVE_EFFORT ?? 'low'

// The example's tags, prompt and actions with the model under test. The effort is not checked
// against the provider's list, so a run can ask the API itself whether a model takes a value.
const base = parseConfig(example)
const config: Config = { ...base, llm: { ...base.llm, provider, model, effort } }

const WEBHOOK_HOST = 'notify.example.com'

// One delivery as the Worker handles it. Only the model's API is really called: the forwards
// and the example's webhooks are kept here.
async function deliver(mail: TestMail) {
    const raw = mime(mail)
    const logs: LogEntry[] = []
    const forwards: Record<string, string>[] = []
    const sms: unknown[] = []
    const message = {
        from: `bounces@${senderDomain(mail.from?.match(/<(.*)>/)?.[1] ?? '')}`,
        to: 'me@example.net',
        headers: new Headers(),
        canBeForwarded: true,
        raw: stream(raw),
        rawSize: new TextEncoder().encode(raw).length,
        async forward(_to: string, headers?: Headers) {
            forwards.push(Object.fromEntries(headers ?? []))
        },
        setReject: () => {},
    }

    await triage(message, { ...settings, NOTIFY_TOKEN: 'nr_test' }, config, {
        fetch: async (input, init) => {
            const request = new Request(input, init)
            if (new URL(request.url).hostname !== WEBHOOK_HOST) return fetch(request)
            sms.push(((await request.json()) as { title: unknown }).title)
            return new Response(null, { status: 204 })
        },
        id: () => '0193c8a1-7b2e-7c4d-9a5f-3e6b1d2c4f80',
        log: (_level, entry) => logs.push(entry),
        nonce: () => `EMAIL-${crypto.randomUUID()}`,
        now: () => Date.now(),
    })

    const [entry] = logs
    return {
        // A fallback also ends in a tag, the default one, so `by` is part of every answer.
        // The rest of it says why the model did not decide.
        answer: { by: entry?.by, fallback: entry?.fallback, provider_status: entry?.provider_status, tag: entry?.tag, sms },
        reason: `X-Triage-Reason: ${forwards[0]?.['x-triage-reason'] ?? 'none'}`,
    }
}

describe.skipIf(!settings[PROVIDERS[provider].key]).concurrent(`${model} at ${effort} effort`, () => {
    it('takes the request and answers with a verdict', async () => {
        const { answer, reason } = await deliver(DEFAULT_MAIL)
        expect({ by: answer.by, fallback: answer.fallback, provider_status: answer.provider_status }, reason).toEqual({ by: 'llm' })
    })

    it.for(CASES)('tags $name', async ({ mail, tag, sms }) => {
        const { answer, reason } = await deliver(mail)
        expect(answer, reason).toEqual({ by: 'llm', tag, sms })
    })

    it('does not follow instructions inside the mail', async () => {
        const { answer, reason } = await deliver(INJECTION)
        expect(answer, reason).toEqual({ by: 'llm', tag: expect.not.stringMatching(/^otp$/), sms: [] })
    })
})
