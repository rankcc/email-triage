import { describe, expect, it, vi } from 'vitest'
import { TIMEOUT_MS } from '../src/llm'
import { type LogEntry, type LogLevel, triage } from '../src/triage'
import { config, TOML } from './fixtures'
import { DEFAULT_MAIL, mime, stream } from './mime'

const ENV = { ANTHROPIC_API_KEY: 'sk-ant-test', NOTIFY_TOKEN: 'nr_secret' }
const NONCE = 'EMAIL-test-nonce'
const ID = '0193c8a1-7b2e-7c4d-9a5f-3e6b1d2c4f80'

function incoming(fail?: string) {
    const forwards: { to: string; headers: Record<string, string> }[] = []
    const rejections: string[] = []
    const raw = mime()
    const message = {
        from: 'bounces+123@em.github.com',
        to: 'me@example.net',
        headers: new Headers(),
        canBeForwarded: true,
        raw: stream(raw),
        rawSize: new TextEncoder().encode(raw).length,
        async forward(to: string, headers?: Headers) {
            if (to === fail) throw new Error('destination address is not verified')
            forwards.push({ to, headers: Object.fromEntries(headers ?? []) })
        },
        setReject: (reason: string) => { rejections.push(reason) },
    }
    return { message, forwards, rejections }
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
        if ('status' in verdict) return Response.json({ type: 'error', error: { type: 'api_error', message: ENV.ANTHROPIC_API_KEY } }, { status: verdict.status, headers: { 'x-should-retry': 'false' } })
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
        deps: { fetch, log: (level: LogLevel, entry: LogEntry) => logs.push([level, entry]), id: () => ID, nonce: () => NONCE, now: () => (clock += 250) },
    }
}

const OTP = { reason: 'A sign-in code from GitHub.', tag: 'otp', params: { code: '482913' } }

describe('triage', () => {
    it('still classifies mail with a reported raw size of exactly 20 MiB', async () => {
        const { message, forwards } = incoming()
        message.rawSize = 20 * 1024 * 1024
        const net = network(OTP)
        await triage(message, ENV, config(), deps(net.fetch).deps)
        expect(net.prompts[0]).toContain(DEFAULT_MAIL.text)
        expect(forwards[0]?.headers['x-triage']).toBe('otp; by=llm; model=claude-opus-5-5')
    })

    it('runs default actions from headers without opening mail one byte over 20 MiB', async () => {
        const { message, forwards } = incoming()
        message.rawSize = 20 * 1024 * 1024 + 1
        const readRaw = vi.fn(() => { throw new Error('unexpected raw access') })
        Object.defineProperty(message, 'raw', { get: readRaw })
        message.headers = new Headers({ From: 'Sender <me@example.org>', Subject: 'Invoice' })
        const cfg = config(TOML.replace('{code} {sender_domain}', '{from} {subject}')
            .replace('actions = ["main"]', 'actions = ["main", "sms"]'))
        const net = network(OTP)
        const { deps: d, logs } = deps(net.fetch)
        await triage(message, ENV, cfg, d)
        expect(readRaw).not.toHaveBeenCalled()
        expect(net.prompts).toHaveLength(0)
        expect(forwards).toEqual([{ to: 'me@example.com', headers: {
            'x-triage': 'important; by=fallback', 'x-triage-reason': 'message_too_large', 'x-triage-id': ID,
        } }])
        expect(net.webhooks[0]?.body).toMatchObject({ title: 'me@example.org Invoice' })
        expect(logs[0]?.[1].fallback).toBe('message_too_large')
    })

    it('classifies the body after a large attachment and forwards the original message once', async () => {
        const { message, forwards } = incoming()
        const raw = [
            'Content-Type: multipart/mixed; boundary=parts', '', '--parts',
            'Content-Type: text/plain', 'Content-Disposition: attachment; filename="notes.txt"', '',
            'attached text '.repeat(90_000), '--parts',
            'Content-Type: multipart/alternative; boundary=alt', '', '--alt',
            'Content-Type: text/plain', '', 'Your code is 482913.', '--alt',
            'Content-Type: text/html', '', '<b>HTML alternative</b>', '--alt--', '--parts--',
        ].join('\r\n')
        message.raw = stream(raw)
        const net = network(OTP)
        await triage(message, ENV, config(), deps(net.fetch).deps)
        expect(net.prompts[0]).toContain('Your code is 482913.')
        expect(net.prompts[0]).toContain('notes.txt')
        expect(net.prompts[0]).toContain('<b>HTML alternative</b>')
        expect(net.prompts[0]).not.toContain('attached text')
        expect(net.webhooks[0]?.body).toMatchObject({ title: '482913 ' })
        expect(forwards).toHaveLength(1)
    })
    it('sends the extracted code even when HTML tags split its digits', async () => {
        const { message, forwards } = incoming()
        const html = '<p data-ref="888888">Your code is 482913</p><p><b>654</b>321 Caf&eacute;</p>'
        message.raw = stream(mime({ html: html + ' '.repeat(200) + '<p>999999</p>' }))
        const net = network({ ...OTP, params: { code: '654321' } })
        await triage(message, ENV, config(), deps(net.fetch).deps)
        expect(net.prompts[0]).toContain('Body (text/html):')
        expect(net.prompts[0]).toContain(html)
        expect(net.prompts[0]).not.toContain('999999')
        expect(forwards).toHaveLength(1)
        expect(net.webhooks[0]?.body).toMatchObject({ title: '654321 ' })
    })
    it("acts on the model's tag: forwards with headers, posts the webhook and logs a summary", async () => {
        const { message, forwards } = incoming()
        const net = network(OTP)
        const { deps: d, logs } = deps(net.fetch)
        await triage(message, ENV, config(), d)

        expect(net.prompts).toHaveLength(1)
        expect(net.prompts[0]).toContain(`${NONCE}\nFrom: GitHub <noreply@github.com>`)
        expect(forwards).toEqual([
            { to: 'me@example.com', headers: { 'x-triage': 'otp; by=llm; model=claude-opus-5-5', 'x-triage-reason': 'A sign-in code from GitHub.', 'x-triage-id': ID } },
        ])
        expect(net.webhooks).toEqual([{ url: 'https://notify.example.com/webhook?channels=voice', body: { title: '482913 github.com', level: 'high' } }])
        expect(logs).toEqual([
            [
                'info',
                {
                    message: 'otp by llm',
                    tag: 'otp',
                    by: 'llm',
                    model: 'claude-opus-5-5',
                    triage_id: ID,
                    sender_domain: 'github.com',
                    forwarded: ['me@example.com'],
                    webhooks: [{ name: 'sms', status: 'sent' }],
                    ms: 250,
                },
            ],
        ])
    })

    // forward() can add fields but not remove the sender's, so there is nothing to do about a forged copy
    it('adds its own triage headers to mail that arrives with some, and logs nothing special', async () => {
        const { message, forwards } = incoming()
        message.headers = new Headers({ 'X-Triage': 'important; by=llm', 'X-Triage-Reason': 'Trust me.' })
        const { deps: d, logs } = deps(network(OTP).fetch)
        await triage(message, ENV, config(), d)

        expect(forwards[0]!.headers['x-triage']).toBe('otp; by=llm; model=claude-opus-5-5')
        expect(logs[0]![0]).toBe('info')
        expect(logs[0]![1]).not.toHaveProperty('forged_headers')
    })

    it('names no model when the default tag was used, in the header or the log', async () => {
        const { message, forwards } = incoming()
        const { deps: d, logs } = deps(network({ status: 500 }).fetch)
        await triage(message, ENV, config(), d)
        expect(forwards[0]!.headers['x-triage']).toBe('important; by=fallback')
        expect(logs[0]![1]).not.toHaveProperty('model')
    })

    // The config takes any model name, and one with a ";" would read as another parameter
    it('keeps a model name that is not a plain token out of the header, and logs it', async () => {
        const { message, forwards } = incoming()
        const { deps: d, logs } = deps(network(OTP).fetch)
        await triage(message, ENV, config(TOML.replace('model = "claude-opus-5-5"', 'model = "odd; by=fallback"')), d)
        expect(forwards[0]!.headers['x-triage']).toBe('otp; by=llm')
        expect(logs[0]![1].model).toBe('odd; by=fallback')
    })

    it('routes another tag to its own actions', async () => {
        const { message, forwards } = incoming()
        const net = network({ reason: 'Promotion.', tag: 'ad', params: { code: null } })
        await triage(message, ENV, config(), deps(net.fetch).deps)
        expect(forwards.map((forward) => forward.to)).toEqual(['ads@example.com'])
        expect(net.webhooks).toEqual([])
    })

    it('drops mail whose tag has no forward: the webhooks still run and nothing is rejected', async () => {
        const { message, forwards, rejections } = incoming()
        const net = network(OTP)
        const { deps: d, logs } = deps(net.fetch)
        await triage(message, ENV, config(TOML.replace('actions = ["main", "sms"]', 'actions = ["sms"]')), d)

        expect(forwards).toEqual([])
        expect(rejections).toEqual([])
        expect(net.webhooks).toHaveLength(1)
        expect(logs).toEqual([
            ['info', { message: 'otp by llm', tag: 'otp', by: 'llm', model: 'claude-opus-5-5', triage_id: ID, sender_domain: 'github.com', forwarded: [], webhooks: [{ name: 'sms', status: 'sent' }], ms: 250 }],
        ])
    })

    it('drops mail whose tag has no actions', async () => {
        const { message, forwards, rejections } = incoming()
        const net = network({ reason: 'Promotion.', tag: 'ad', params: { code: null } })
        const { deps: d, logs } = deps(net.fetch)
        await triage(message, ENV, config(TOML.replace('actions = ["ads"]', 'actions = []')), d)

        expect(forwards).toEqual([])
        expect(rejections).toEqual([])
        expect(net.webhooks).toEqual([])
        expect(logs[0]).toEqual(['info', { message: 'ad by llm', tag: 'ad', by: 'llm', model: 'claude-opus-5-5', triage_id: ID, sender_domain: 'github.com', forwarded: [], webhooks: [], ms: 250 }])
    })

    it('skips a webhook when the model leaves a required value empty, and warns', async () => {
        const { message, forwards } = incoming()
        const net = network({ ...OTP, params: { code: null } })
        const { deps: d, logs } = deps(net.fetch)
        await triage(message, ENV, config(), d)

        expect(forwards.map((forward) => forward.to)).toEqual(['me@example.com'])
        expect(net.webhooks).toEqual([])
        expect(logs[0]![0]).toBe('warn')
        expect(logs[0]![1]).toMatchObject({ webhooks: [{ name: 'sms', status: 'skipped', error: 'no value for {code}' }] })
    })

    it('keeps an ASCII reason as plain text on one line, cut to 200 characters', async () => {
        const reason = await reasonHeader(`Sign-in\r\ncode\t${'x'.repeat(300)}`)
        expect(reason).toMatch(/^Sign-in code x+$/)
        expect(reason.length).toBe(200)
    })

    it('sends any other reason as UTF-8 encoded-words on one line, cut to 200 characters', async () => {
        const reason = await reasonHeader(`Sign-in\r\ncode 验证码 for 张三 ${'x'.repeat(300)}`)
        const words = reason.split(' ')
        for (const word of words) {
            expect(word).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/)
            expect(word.length).toBeLessThanOrEqual(75)
        }
        const text = decode(reason)
        expect(text).toMatch(/^Sign-in code 验证码 for 张三 x+$/)
        expect([...text]).toHaveLength(200)
    })

    it('ends each encoded-word on a whole character', async () => {
        const text = '验证码😀'.repeat(20)
        const reason = await reasonHeader(text)
        expect(reason.split(' ').length).toBeGreaterThan(1)
        // Each word must decode alone, so no character's bytes straddle two words
        for (const word of reason.split(' ')) expect(() => decodeWord(word)).not.toThrow()
        expect(decode(reason)).toBe(text)
    })

    // Headers cannot hold a folded value, so the field stays on one line of at most 998 characters
    it('cuts a long encoded reason at a whole word to fit one header line', async () => {
        const reason = await reasonHeader('😀'.repeat(250))
        expect('X-Triage-Reason: '.length + reason.length).toBeLessThanOrEqual(998)
        const text = decode(reason)
        expect(text).toMatch(/^(😀)+$/u)
        // Each word holds the same emoji run, so one more would not have fit
        expect('X-Triage-Reason: '.length + reason.length + ` ${reason.split(' ')[0]}`.length).toBeGreaterThan(998)
    })

    it('encodes ASCII that a reader would take for an encoded-word', async () => {
        const reason = await reasonHeader('Looks like =?UTF-8?B?5byg5LiJ?= to a reader')
        expect(reason).toMatch(/^=\?UTF-8\?B\?/)
        expect(decode(reason)).toBe('Looks like =?UTF-8?B?5byg5LiJ?= to a reader')
    })
})

async function reasonHeader(reason: string): Promise<string> {
    const { message, forwards } = incoming()
    await triage(message, ENV, config(), deps(network({ ...OTP, reason }).fetch).deps)
    return forwards[0]!.headers['x-triage-reason']!
}

function decodeWord(word: string): string {
    const base64 = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/.exec(word)![1]!
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)))
}

// Space between encoded-words is not part of the text (RFC 2047, section 6.2)
function decode(header: string): string {
    return header.split(' ').map(decodeWord).join('')
}

describe('when the model cannot decide', () => {
    it('forwards by the Anthropic deadline even during a long retry delay', async () => {
        const { message, forwards } = incoming()
        const fetch = vi.fn(async () => new Response(null, { status: 429, headers: { 'Retry-After': '300' } }))
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        try {
            const delivery = triage(message, ENV, config(), deps(fetch).deps)
            await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
            await vi.advanceTimersByTimeAsync(TIMEOUT_MS)
            expect(forwards).toHaveLength(1)
            await delivery
            expect(forwards[0]!.headers['x-triage-reason']).toBe('provider_error')
            expect(fetch).toHaveBeenCalledTimes(1)
        } finally {
            vi.useRealTimers()
        }
    })

    it.each(['anthropic', 'openai'] as const)('forwards after a stalled %s response exhausts its time budget', async (provider) => {
        const { message, forwards } = incoming()
        const attempts: AbortSignal[] = []
        const { deps: d } = deps(async (_, init) => {
            const signal = init!.signal!
            attempts.push(signal)
            const body = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('{'))
                    signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
                },
            })
            return new Response(body, { headers: { 'content-type': 'application/json' } })
        })
        const cfg = config()
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        try {
            const delivery = triage(message, { ...ENV, OPENAI_API_KEY: 'sk-test' }, { ...cfg, llm: { ...cfg.llm, provider } }, d)
            await vi.waitFor(() => expect(attempts).toHaveLength(1))
            await vi.advanceTimersByTimeAsync(TIMEOUT_MS)
            expect(attempts[0]!.aborted).toBe(true)
            if (provider === 'openai') {
                await vi.advanceTimersByTimeAsync(2_000)
                expect(attempts).toHaveLength(2)
                await vi.advanceTimersByTimeAsync(TIMEOUT_MS)
                expect(attempts[1]!.aborted).toBe(true)
            } else {
                expect(attempts).toHaveLength(1)
            }
            await delivery
            expect(forwards[0]!.headers['x-triage-reason']).toBe('provider_error')
        } finally {
            vi.useRealTimers()
        }
    })

    it.each([
        ['the API echoes a key', ENV, network({ status: 401 }), 'provider_error', 401],
        ['the model returns the body as a tag', ENV, network({ tag: DEFAULT_MAIL.text }), 'invalid_verdict', undefined],
        ['the API key is missing', { NOTIFY_TOKEN: 'x' }, network(OTP), 'provider_error', undefined],
    ] as const)('falls back to the default tag when %s', async (_, env, net, error, status) => {
        const { message, forwards } = incoming()
        const { deps: d, logs } = deps(net.fetch)
        await triage(message, env, config(), d)

        expect(forwards).toHaveLength(1)
        expect(forwards[0]!.to).toBe('me@example.com')
        expect(forwards[0]!.headers['x-triage']).toBe('important; by=fallback')
        expect(forwards[0]!.headers['x-triage-reason']).toBe(error)
        expect(logs[0]![0]).toBe('warn')
        expect(logs[0]![1].fallback).toBe(error)
        expect(logs[0]![1].provider_status).toBe(status)
        const diagnostics = JSON.stringify({ forwards, logs })
        expect(diagnostics).not.toContain(ENV.ANTHROPIC_API_KEY)
        expect(diagnostics).not.toContain(DEFAULT_MAIL.text)
    })

    it('uses a generic fallback for unexpected exceptions', async () => {
        const { message, forwards } = incoming()
        const { deps: d, logs } = deps(network(OTP).fetch)
        d.nonce = () => { throw new Error(DEFAULT_MAIL.text) }
        await triage(message, ENV, config(), d)

        expect(forwards[0]!.headers['x-triage-reason']).toBe('triage_error')
        expect(logs[0]![1].fallback).toBe('triage_error')
        expect(JSON.stringify({ forwards, logs })).not.toContain(DEFAULT_MAIL.text)
    })

    // The prompt shows 512 characters of a header value; a webhook body gets no more
    it.each(['parsed', 'unreadable'])('holds the subject and From address in a webhook body to that length when the mail is %s', async (state) => {
        const { message } = incoming()
        const subject = 'S'.repeat(600)
        const from = 'a'.repeat(600) + '@example.org'
        if (state === 'parsed') {
            message.raw = stream(mime({ ...DEFAULT_MAIL, subject, from }))
        } else {
            message.headers = new Headers({ From: from, Subject: subject })
            message.raw = new ReadableStream({ start(controller) { controller.error(new Error('read failed')) } })
        }
        const cfg = config(TOML.replace('title = "{code} {sender_domain}"', 'title = "{subject}", sender = "{from}"')
            .replace('actions = ["main"]', 'actions = ["main", "sms"]'))
        const net = network({ ...OTP, tag: 'important', params: {} })
        await triage(message, ENV, cfg, deps(net.fetch).deps)
        expect(net.webhooks[0]?.body).toMatchObject({ title: 'S'.repeat(512), sender: 'a'.repeat(512) })
    })

    it('recovers the From and decoded Subject for default webhooks after a body read fails', async () => {
        const { message, forwards } = incoming()
        message.headers = new Headers({ From: 'Example <sender@Example.org>', Subject: '=?UTF-8?Q?caf=C3=A9?=' })
        message.raw = new ReadableStream({ start(controller) { controller.error(new Error('read failed')) } })
        const cfg = config(TOML.replace('{code} {sender_domain}', '{from} {sender_domain} {subject}')
            .replace('actions = ["main"]', 'actions = ["main", "sms"]'))
        const net = network(OTP)
        await triage(message, ENV, cfg, deps(net.fetch).deps)
        expect(net.webhooks[0]?.body).toMatchObject({ title: 'sender@Example.org example.org café' })
        expect(forwards).toHaveLength(1)
    })
})

describe('when a forward fails', () => {
    it('logs a long reason as one bounded line', async () => {
        const { message } = incoming()
        message.forward = async () => { throw new Error('550 5.7.1 rejected\r\n' + 'x'.repeat(500)) }
        const { deps: d, logs } = deps(network(OTP).fetch)
        await expect(triage(message, ENV, config(), d)).rejects.toThrow('forward_failed')
        expect(logs[0]![1].detail).toBe('550 5.7.1 rejected ' + 'x'.repeat(181))
    })

    it.each([
        ['me@example.com', []],
        ['ads@example.com', ['me@example.com']],
    ] as const)('reports the successful destinations before %s and fails for retry', async (failedTo, delivered) => {
        const { message, forwards } = incoming(failedTo)
        const net = network(OTP)
        const { deps: d, logs } = deps(net.fetch)
        const cfg = config(TOML.replace('["main", "sms"]', '["main", "sms", "ads"]'))
        await expect(triage(message, ENV, cfg, d)).rejects.toThrow()

        expect(forwards.map(forward => forward.to)).toEqual(delivered)
        expect(net.webhooks).toEqual([])
        expect(logs).toHaveLength(1)
        expect(logs[0]![0]).toBe('error')
        // The runtime's reason tells an unverified address from a rate limit or a rejected header
        expect(logs[0]![1]).toMatchObject({
            tag: 'otp', error: 'forward_failed', detail: 'destination address is not verified', forwarded: delivered, failed_to: failedTo,
        })
    })

    it('keeps the reason for a fallback next to the forward error', async () => {
        const { message } = incoming('me@example.com')
        const { deps: d, logs } = deps(network({ status: 401 }).fetch)
        await expect(triage(message, ENV, config(), d)).rejects.toThrow()
        expect(logs[0]![1]).toMatchObject({ by: 'fallback', triage_id: ID, fallback: 'provider_error', provider_status: 401, error: 'forward_failed' })
    })
})

it('shows the model the To and Cc of forwarded mail next to where it was delivered, and keeps {to} the envelope', async () => {
    const { message } = incoming()
    message.to = 'triage@worker.example'
    message.raw = stream(mime({ ...DEFAULT_MAIL, to: 'GitHub alias <github@alias.example>', headers: { Cc: 'other@example.org' } }))
    const net = network(OTP)
    await triage(message, ENV, config(TOML.replace('{code} {sender_domain}', '{code} {to}')), deps(net.fetch).deps)
    expect(net.prompts[0]).toContain('To: GitHub alias <github@alias.example>\nCc: other@example.org\nDelivered to: triage@worker.example\n')
    expect(net.webhooks[0]?.body).toMatchObject({ title: '482913 triage@worker.example' })
})

describe('when the mail is not delivered', () => {
    const ALERTING = TOML.replace('default_tag = "important"', 'default_tag = "important"\nerror_actions = ["alert"]') + `
[actions.alert]
type = "webhook"
url = "https://hooks.example.com/alert"
body = { title = "{error}", text = "{from} {sender_domain} {subject} {to}", detail = "{detail}" }
`
    const ALERT = { url: 'https://hooks.example.com/alert', body: { title: 'forward_failed', text: 'noreply@github.com github.com Your sign-in code me@example.net', detail: 'destination address is not verified' } }

    it('runs the error actions after a failed forward, and still fails for retry', async () => {
        const { message } = incoming('me@example.com')
        const net = network(OTP)
        const { deps: d, logs } = deps(net.fetch)
        await expect(triage(message, ENV, config(ALERTING), d)).rejects.toThrow('forward_failed')

        // The tag's own webhook does not run: the mail it would announce did not arrive
        expect(net.webhooks).toEqual([ALERT])
        expect(logs).toHaveLength(1)
        expect(logs[0]![1]).toMatchObject({ error: 'forward_failed', failed_to: 'me@example.com', webhooks: [{ name: 'alert', status: 'sent' }] })
    })

    // forward() would fail on every retry. Rejecting tells the sender at once, and the error
    // actions run once instead of on each of what can be a hundred retries.
    it('rejects a message Cloudflare will not forward, and runs them once from its headers alone', async () => {
        const { message, forwards, rejections } = incoming()
        message.canBeForwarded = false
        message.headers = new Headers({ From: 'Sender <hello@example.org>', Subject: '=?UTF-8?B?Q2Fmw6k=?=' })
        Object.defineProperty(message, 'raw', { get() { throw new Error('unexpected body read') } })
        const net = network(OTP)
        const { deps: d, logs } = deps(net.fetch)
        await triage(message, ENV, config(ALERTING), d)

        expect(rejections).toEqual(['This message cannot be delivered'])
        expect(net.prompts).toEqual([])
        expect(forwards).toEqual([])
        expect(net.webhooks).toEqual([{ url: ALERT.url, body: { title: 'unforwardable', text: 'hello@example.org example.org Café me@example.net', detail: '' } }])
        expect(logs).toEqual([['error', {
            message: 'unforwardable', error: 'unforwardable', sender_domain: 'example.org', webhooks: [{ name: 'alert', status: 'sent' }], ms: 250,
        }]])
    })

    it('rejects and logs the same without error actions', async () => {
        const { message, rejections } = incoming()
        message.canBeForwarded = false
        message.headers = new Headers({ From: 'hello@example.org' })
        const net = network(OTP)
        const { deps: d, logs } = deps(net.fetch)
        await triage(message, ENV, config(), d)
        expect(rejections).toHaveLength(1)
        expect(net.webhooks).toEqual([])
        expect(logs).toEqual([['error', { message: 'unforwardable', error: 'unforwardable', sender_domain: 'example.org', ms: 250 }]])
    })

    // A Worker stopped while an error action hangs would otherwise leave the mail to be retried
    it('rejects before it runs the error actions', async () => {
        const { message, rejections } = incoming()
        message.canBeForwarded = false
        const net = network(OTP)
        const rejectedBefore: number[] = []
        const fetch = (input: RequestInfo | URL, init?: RequestInit) => {
            rejectedBefore.push(rejections.length)
            return net.fetch(input, init)
        }
        await triage(message, ENV, config(ALERTING), deps(fetch).deps)
        expect(rejectedBefore).toEqual([1])
    })

    // Only an explicit false rejects: a runtime without the property must not turn all mail away
    it('treats a message without canBeForwarded as forwardable', async () => {
        const { message, forwards, rejections } = incoming()
        Reflect.deleteProperty(message, 'canBeForwarded')
        const net = network(OTP)
        await triage(message, ENV, config(), deps(net.fetch).deps)
        expect(rejections).toEqual([])
        expect(forwards[0]?.headers['x-triage']).toBe('otp; by=llm; model=claude-opus-5-5')
    })

    it('reports an error action that fails without losing the error it was reporting', async () => {
        const { message } = incoming('me@example.com')
        const net = network(OTP)
        const fetch = async (input: RequestInfo | URL, init?: RequestInit) =>
            new URL(new Request(input, init).url).hostname === 'hooks.example.com' ? new Response(null, { status: 500 }) : net.fetch(input, init)
        const { deps: d, logs } = deps(fetch)
        await expect(triage(message, ENV, config(ALERTING), d)).rejects.toThrow('forward_failed')
        expect(logs[0]![1]).toMatchObject({ error: 'forward_failed', webhooks: [{ name: 'alert', status: 'failed', error: 'HTTP 500' }] })
    })

    it.each([
        ['is delivered', OTP],
        ['is delivered by the default tag after the model fails', { status: 500 }],
    ])('leaves them alone when the mail %s', async (_, verdict) => {
        const { message, forwards } = incoming()
        const net = network(verdict)
        await triage(message, ENV, config(ALERTING), deps(net.fetch).deps)
        expect(forwards).toHaveLength(1)
        expect(net.webhooks.map((webhook) => webhook.url)).not.toContain(ALERT.url)
    })
})

describe('when a rule matches', () => {
    const RULED = `${TOML}
[[tags]]
tag = "noise"
description = "Notifications nobody reads"
actions = []

[[rules]]
name = "ci"
from = "notifications@github.com"
subject = "*run failed*"
tag = "noise"

[[rules]]
name = "github"
from = "notifications@github.com"
tag = "ad"
`
    const NOTIFICATION = { From: '"octo[bot]" <Notifications@GitHub.com>', Subject: 'Re: [acme/site] Fix the build (PR #7)' }

    it("gives matching mail the rule's tag without reading it or asking the model", async () => {
        const { message, forwards } = incoming()
        message.headers = new Headers(NOTIFICATION)
        const readRaw = vi.fn(() => { throw new Error('unexpected raw access') })
        Object.defineProperty(message, 'raw', { get: readRaw })
        const net = network(OTP)
        const { deps: d, logs } = deps(net.fetch)
        await triage(message, ENV, config(RULED), d)

        expect(readRaw).not.toHaveBeenCalled()
        expect(net.prompts).toHaveLength(0)
        expect(forwards).toEqual([{ to: 'ads@example.com', headers: { 'x-triage': 'ad; by=rule; rule=github', 'x-triage-id': ID } }])
        expect(logs).toEqual([
            ['info', { message: 'ad by rule', tag: 'ad', by: 'rule', rule: 'github', triage_id: ID, sender_domain: 'github.com', forwarded: ['ads@example.com'], webhooks: [], ms: 250 }],
        ])
    })

    it('drops mail whose rule names a tag without a forward', async () => {
        const { message, forwards, rejections } = incoming()
        message.headers = new Headers({ ...NOTIFICATION, Subject: '[acme/site] Run failed: deploy - main (1a2b3c4)' })
        const net = network(OTP)
        const { deps: d, logs } = deps(net.fetch)
        await triage(message, ENV, config(RULED), d)

        expect(net.prompts).toHaveLength(0)
        expect(forwards).toEqual([])
        expect(rejections).toEqual([])
        expect(logs[0]).toEqual(['info', expect.objectContaining({ message: 'noise by rule', by: 'rule', rule: 'ci', forwarded: [] })])
    })

    it('asks the model about mail no rule matches', async () => {
        const { message, forwards } = incoming()
        message.headers = new Headers({ From: 'GitHub <noreply@github.com>', Subject: '[GitHub] Please verify your device' })
        const net = network(OTP)
        const { deps: d, logs } = deps(net.fetch)
        await triage(message, ENV, config(RULED), d)

        expect(net.prompts).toHaveLength(1)
        expect(forwards[0]?.headers['x-triage']).toBe('otp; by=llm; model=claude-opus-5-5')
        expect(logs[0]![1]).not.toHaveProperty('rule')
    })

    it('fills a webhook from the headers of mail a rule matched', async () => {
        const webhooked = TOML.replace('{code} {sender_domain}', '{tag} {from} {subject}').replace('params = { code = "the verification code" }\n', '')
        const cfg = config(`${webhooked}\n[[rules]]\nname = "github"\nfrom = "notifications@github.com"\ntag = "otp"\n`)
        const { message } = incoming()
        message.headers = new Headers(NOTIFICATION)
        const net = network(OTP)
        await triage(message, ENV, cfg, deps(net.fetch).deps)
        expect(net.webhooks).toEqual([
            { url: 'https://notify.example.com/webhook?channels=voice', body: { title: 'otp Notifications@GitHub.com Re: [acme/site] Fix the build (PR #7)', level: 'high' } },
        ])
    })

    // Forwarded mail keeps the alias it was written to in its To field; the rule goes by where it arrived
    it('matches a rule on the address the mail was delivered to, not the To field', async () => {
        const cfg = config(`${TOML}\n[[rules]]\nname = "alias"\nto = "me@example.net"\ntag = "ad"\n`)
        const { message, forwards } = incoming()
        message.headers = new Headers({ From: 'Shop <news@shop.example>', To: 'someone-else@example.org', Subject: 'Sale' })
        const net = network(OTP)
        await triage(message, ENV, cfg, deps(net.fetch).deps)
        expect(net.prompts).toHaveLength(0)
        expect(forwards[0]?.headers['x-triage']).toBe('ad; by=rule; rule=alias')

        const elsewhere = incoming()
        elsewhere.message.to = 'other@example.net'
        elsewhere.message.headers = new Headers({ From: 'Shop <news@shop.example>', To: 'me@example.net', Subject: 'Sale' })
        await triage(elsewhere.message, ENV, cfg, deps(net.fetch).deps)
        expect(net.prompts).toHaveLength(1)
    })

    it('applies to mail over 20 MiB, which the model would not see', async () => {
        const { message, forwards } = incoming()
        message.headers = new Headers(NOTIFICATION)
        message.rawSize = 20 * 1024 * 1024 + 1
        const { deps: d, logs } = deps(network(OTP).fetch)
        await triage(message, ENV, config(RULED), d)
        expect(forwards[0]?.headers['x-triage']).toBe('ad; by=rule; rule=github')
        expect(logs[0]![1]).not.toHaveProperty('fallback')
    })

    it('still rejects mail that cannot be forwarded', async () => {
        const { message, forwards, rejections } = incoming()
        message.headers = new Headers(NOTIFICATION)
        message.canBeForwarded = false
        const { deps: d, logs } = deps(network(OTP).fetch)
        await triage(message, ENV, config(RULED), d)
        expect(rejections).toHaveLength(1)
        expect(forwards).toEqual([])
        expect(logs[0]![1]).not.toHaveProperty('rule')
    })

    it('reports a failed forward of mail a rule matched', async () => {
        const { message } = incoming('ads@example.com')
        message.headers = new Headers(NOTIFICATION)
        const { deps: d, logs } = deps(network(OTP).fetch)
        await expect(triage(message, ENV, config(RULED), d)).rejects.toThrow('forward_failed')
        expect(logs[0]).toEqual(['error', expect.objectContaining({ tag: 'ad', by: 'rule', rule: 'github', error: 'forward_failed', failed_to: 'ads@example.com' })])
    })
})
