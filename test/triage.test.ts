import { describe, expect, it } from 'vitest'
import { type LogEntry, type LogLevel, triage } from '../src/triage'
import { config, TOML } from './fixtures'
import { mime, stream } from './mime'

const ENV = { ANTHROPIC_API_KEY: 'sk-ant-test', NOTIFY_TOKEN: 'nr_secret' }
const NONCE = 'EMAIL-test-nonce'

function incoming(fail?: string) {
    const forwards: { to: string; headers: Record<string, string> }[] = []
    const message = {
        from: 'bounces+123@em.github.com',
        to: 'me@example.net',
        raw: stream(mime()),
        async forward(to: string, headers?: Headers) {
            if (to === fail) throw new Error('destination address is not verified')
            forwards.push({ to, headers: Object.fromEntries(headers ?? []) })
        },
    }
    return { message, forwards }
}

// Answers the Anthropic API with the given verdict and every other host with 204
function network(verdict: object | { status: number }) {
    const prompts: string[] = []
    const webhooks: { url: string; body: unknown }[] = []
    const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const request = new Request(input, init)
        const body = (await request.json()) as Record<string, unknown>
        if (new URL(request.url).hostname !== 'api.anthropic.com') {
            webhooks.push({ url: request.url, body })
            return new Response(null, { status: 204 })
        }
        prompts.push((body.messages as { content: string }[])[0]!.content)
        if ('status' in verdict) return Response.json({ type: 'error', error: { type: 'api_error', message: 'boom' } }, { status: verdict.status, headers: { 'x-should-retry': 'false' } })
        return Response.json({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-opus-5-5',
            content: [{ type: 'text', text: JSON.stringify(verdict) }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 5 },
        })
    }
    return { fetch, prompts, webhooks }
}

function deps(fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
    const logs: [LogLevel, LogEntry][] = []
    let clock = 1_000
    return {
        logs,
        deps: { fetch, log: (level: LogLevel, entry: LogEntry) => logs.push([level, entry]), nonce: () => NONCE, now: () => (clock += 250) },
    }
}

const OTP = { reason: 'A sign-in code from GitHub.', tag: 'otp', params: { code: '482913' } }

describe('triage in route mode', () => {
    it("acts on the model's tag: forwards with headers, posts the webhook and logs a summary", async () => {
        const { message, forwards } = incoming()
        const net = network(OTP)
        const { deps: d, logs } = deps(net.fetch)
        await triage(message, ENV, config(), d)

        expect(net.prompts).toHaveLength(1)
        expect(net.prompts[0]).toContain(`${NONCE}\nFrom: GitHub <noreply@github.com>`)
        expect(forwards).toEqual([
            { to: 'me@example.com', headers: { 'x-triage': 'otp; by=llm; mode=route', 'x-triage-reason': 'A sign-in code from GitHub.' } },
        ])
        expect(net.webhooks).toEqual([{ url: 'https://notify.example.com/webhook?channels=voice', body: { title: '482913 github.com', level: 'high' } }])
        expect(logs).toEqual([
            [
                'info',
                {
                    message: 'otp by llm',
                    tag: 'otp',
                    by: 'llm',
                    mode: 'route',
                    sender_domain: 'github.com',
                    forwarded: ['me@example.com'],
                    webhooks: [{ name: 'sms', status: 'sent' }],
                    ms: 250,
                },
            ],
        ])
    })

    it('routes another tag to its own actions', async () => {
        const { message, forwards } = incoming()
        const net = network({ reason: 'Promotion.', tag: 'ad', params: { code: null } })
        await triage(message, ENV, config(), deps(net.fetch).deps)
        expect(forwards.map((forward) => forward.to)).toEqual(['ads@example.com'])
        expect(net.webhooks).toEqual([])
    })

    it('skips a webhook when the model gave a value the mail does not contain, and warns', async () => {
        const { message, forwards } = incoming()
        const net = network({ ...OTP, params: { code: '111111' } })
        const { deps: d, logs } = deps(net.fetch)
        await triage(message, ENV, config(), d)

        expect(forwards.map((forward) => forward.to)).toEqual(['me@example.com'])
        expect(net.webhooks).toEqual([])
        expect(logs[0]![0]).toBe('warn')
        expect(logs[0]![1]).toMatchObject({ dropped: ['code'], webhooks: [{ name: 'sms', status: 'skipped', error: 'no value for {code}' }] })
    })

    it('keeps the reason header to one line of printable ASCII', async () => {
        const { message, forwards } = incoming()
        const net = network({ ...OTP, reason: `Sign-in\r\ncode 验证码 ${'x'.repeat(300)}` })
        await triage(message, ENV, config(), deps(net.fetch).deps)
        const reason = forwards[0]!.headers['x-triage-reason']!
        expect(reason).toMatch(/^Sign-in code x+$/)
        expect(reason.length).toBe(200)
    })
})

describe('triage in tag mode', () => {
    it("labels mail with the model's tag but runs only the default tag's actions", async () => {
        const { message, forwards } = incoming()
        const net = network(OTP)
        const { deps: d, logs } = deps(net.fetch)
        await triage(message, ENV, config(TOML.replace('mode = "route"', 'mode = "tag"')), d)

        expect(forwards).toEqual([
            { to: 'me@example.com', headers: { 'x-triage': 'otp; by=llm; mode=tag', 'x-triage-reason': 'A sign-in code from GitHub.' } },
        ])
        expect(net.webhooks).toEqual([])
        expect(logs[0]![1]).toMatchObject({ message: 'otp by llm, handled as important', mode: 'tag' })
    })
})

describe('when the model cannot decide', () => {
    it.each([
        ['the API fails', ENV, network({ status: 500 }), /^500 /],
        ['the answer names no known tag', ENV, network({ reason: 'r', tag: 'spam' }), /^the answer names an unknown tag "spam"$/],
        ['the API key is missing', { NOTIFY_TOKEN: 'x' }, network(OTP), /^ANTHROPIC_API_KEY is not set$/],
    ])('falls back to the default tag when %s', async (_, env, net, error) => {
        const { message, forwards } = incoming()
        const { deps: d, logs } = deps(net.fetch)
        await triage(message, env, config(), d)

        expect(forwards).toHaveLength(1)
        expect(forwards[0]!.to).toBe('me@example.com')
        expect(forwards[0]!.headers['x-triage']).toBe('important; by=fallback; mode=route')
        expect(forwards[0]!.headers['x-triage-reason']).toMatch(error)
        expect(logs[0]![0]).toBe('warn')
        expect(logs[0]![1].error).toMatch(error)
    })
})

describe('when a forward fails', () => {
    it('logs an error and fails, so the sending server retries', async () => {
        const { message } = incoming('me@example.com')
        const net = network(OTP)
        const { deps: d, logs } = deps(net.fetch)
        await expect(triage(message, ENV, config(), d)).rejects.toThrow('destination address is not verified')

        expect(net.webhooks).toEqual([])
        expect(logs).toHaveLength(1)
        expect(logs[0]![0]).toBe('error')
        expect(logs[0]![1]).toMatchObject({ tag: 'otp', error: 'forward failed: destination address is not verified' })
    })
})
