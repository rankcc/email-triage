import { describe, expect, it, vi } from 'vitest'
import { TIMEOUT_MS } from '../src/llm'
import { type LogEntry, type LogLevel, triage } from '../src/triage'
import { config, TOML } from './fixtures'
import { DEFAULT_MAIL, mime, stream } from './mime'

const ENV = { ANTHROPIC_API_KEY: 'sk-ant-test', NOTIFY_TOKEN: 'nr_secret' }
const NONCE = 'EMAIL-test-nonce'

function incoming(fail?: string) {
    const forwards: { to: string; headers: Record<string, string> }[] = []
    const raw = mime()
    const message = {
        from: 'bounces+123@em.github.com',
        to: 'me@example.net',
        headers: new Headers(),
        raw: stream(raw),
        rawSize: new TextEncoder().encode(raw).length,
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
        deps: { fetch, log: (level: LogLevel, entry: LogEntry) => logs.push([level, entry]), nonce: () => NONCE, now: () => (clock += 250) },
    }
}

const OTP = { reason: 'A sign-in code from GitHub.', tag: 'otp', params: { code: '482913' } }

describe('triage in route mode', () => {
    it('still classifies mail with a reported raw size of exactly 20 MiB', async () => {
        const { message, forwards } = incoming()
        message.rawSize = 20 * 1024 * 1024
        const net = network(OTP)
        await triage(message, ENV, config(), deps(net.fetch).deps)
        expect(net.prompts[0]).toContain(DEFAULT_MAIL.text)
        expect(forwards[0]?.headers['x-triage']).toBe('otp; by=llm; mode=route')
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
            'x-triage': 'important; by=fallback; mode=route', 'x-triage-reason': 'message_too_large',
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
        expect(net.prompts[0]).not.toMatch(/attached text|HTML alternative/)
        expect(net.webhooks[0]?.body).toMatchObject({ title: '482913 ' })
        expect(forwards).toHaveLength(1)
    })
    // The check is against the excerpt the model read, so markup is neither decoded nor skipped
    it.each([
        ['kept', 'written out in the text', '482913'],
        ['kept', 'written out in an attribute', '888888'],
        ['dropped', 'split by a tag', '654321'],
        ['dropped', 'written as entities', 'Café'],
        ['dropped', 'past the cut', '999999'],
    ])('is %s for an HTML-only value %s', async (outcome, _, code) => {
        const { message, forwards } = incoming()
        const html = '<p data-ref="888888">Your code is 482913</p><p><b>654</b>321 Caf&eacute;</p>'
        message.raw = stream(mime({ html: html + ' '.repeat(200) + '<p>999999</p>' }))
        const net = network({ ...OTP, params: { code } })
        const { deps: d, logs } = deps(net.fetch)
        await triage(message, ENV, config(), d)
        expect(net.prompts[0]).toContain('Body format: text/html')
        expect(net.prompts[0]).toContain(html)
        expect(net.prompts[0]).not.toContain('999999')
        expect(forwards).toHaveLength(1)
        if (outcome === 'kept') {
            expect(net.webhooks[0]?.body).toMatchObject({ title: `${code} ` })
        } else {
            expect(net.webhooks).toHaveLength(0)
            expect(logs[0]![1].dropped).toEqual(['code'])
        }
    })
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

    it('warns when the mail arrives with triage headers of its own, which forward() cannot remove', async () => {
        const { message, forwards } = incoming()
        message.headers = new Headers({ 'X-Triage': 'important; by=llm; mode=route', 'X-Triage-Reason': 'Trust me.' })
        const { deps: d, logs } = deps(network(OTP).fetch)
        await triage(message, ENV, config(), d)

        expect(forwards[0]!.headers['x-triage']).toBe('otp; by=llm; mode=route')
        expect(logs[0]![0]).toBe('warn')
        expect(logs[0]![1].forged_headers).toEqual(['x-triage', 'x-triage-reason'])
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
        expect(forwards[0]!.headers['x-triage']).toBe('important; by=fallback; mode=route')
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
        expect(logs[0]![1]).toMatchObject({ by: 'fallback', fallback: 'provider_error', provider_status: 401, error: 'forward_failed' })
    })
})
