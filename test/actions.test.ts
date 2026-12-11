import { describe, expect, it } from 'vitest'
import { runActions } from '../src/actions'
import type { Action } from '../src/config'
import { render } from '../src/template'

const MAIN: Action = { name: 'main', type: 'forward', to: 'me@example.com' }
const COPY: Action = { name: 'copy', type: 'forward', to: 'archive@example.com' }
const SMS: Action = {
    name: 'sms',
    type: 'webhook',
    url: 'https://notify.example.com/webhook?channels=voice',
    headers: { Authorization: 'Bearer ${NOTIFY_TOKEN}' },
    body: { title: '{code} {sender_domain}', level: 'high' },
}

const VALUES = { tag: 'otp', from: 'noreply@github.com', sender_domain: 'github.com', subject: 'Code', to: 'me@example.net', code: '482913' }
const HEADERS = { 'X-Triage': 'otp; by=llm' }
const ENV = { NOTIFY_TOKEN: 'nr_secret' }

function fakeMessage(fail?: string) {
    const forwards: { to: string; headers: Record<string, string> }[] = []
    const message = {
        async forward(to: string, headers?: Headers) {
            if (to === fail) throw new Error('destination address is not verified')
            forwards.push({ to, headers: Object.fromEntries(headers ?? []) })
        },
    }
    return { message, forwards }
}

function fakeFetch(respond: (request: Request) => Response = () => new Response(null, { status: 204 })) {
    const requests: Request[] = []
    const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        requests.push(request.clone())
        return respond(request)
    }
    return { fetch, requests }
}

describe('runActions', () => {
    it('forwards to each destination in order, with the triage headers', async () => {
        const { message, forwards } = fakeMessage()
        const { fetch } = fakeFetch()
        const outcome = await runActions([MAIN, COPY], { message, headers: HEADERS, values: VALUES, env: ENV, fetch })

        expect(forwards).toEqual([
            { to: 'me@example.com', headers: { 'x-triage': 'otp; by=llm' } },
            { to: 'archive@example.com', headers: { 'x-triage': 'otp; by=llm' } },
        ])
        expect(outcome).toEqual({ forwarded: ['me@example.com', 'archive@example.com'], webhooks: [] })
    })

    it('lets a failed forward fail the run, before any webhook', async () => {
        const { message } = fakeMessage('archive@example.com')
        const { fetch, requests } = fakeFetch()
        await expect(runActions([SMS, MAIN, COPY], { message, headers: HEADERS, values: VALUES, env: ENV, fetch })).rejects.toMatchObject({
            message: 'forward_failed', forwarded: ['me@example.com'], failedTo: 'archive@example.com',
            cause: new Error('destination address is not verified'),
        })
        expect(requests).toHaveLength(0)
    })

    it.each(['Content-Type', 'content-type'])('posts JSON with a single media type when %s is configured', async (header) => {
        const { message } = fakeMessage()
        const { fetch, requests } = fakeFetch()
        const webhook = { ...SMS, headers: { ...SMS.headers, [header]: 'application/json' } }
        const outcome = await runActions([MAIN, webhook], { message, headers: HEADERS, values: VALUES, env: ENV, fetch })

        expect(outcome.webhooks).toEqual([{ name: 'sms', status: 'sent' }])
        const request = requests[0]!
        expect(request.method).toBe('POST')
        expect(request.url).toBe('https://notify.example.com/webhook?channels=voice')
        expect(request.headers.get('authorization')).toBe('Bearer nr_secret')
        expect(request.headers.get('content-type')).toBe('application/json')
        expect(await request.json()).toEqual({ title: '482913 github.com', level: 'high' })
    })

    it('keeps mail text inside JSON strings', async () => {
        const { message } = fakeMessage()
        const { fetch, requests } = fakeFetch()
        const values = { ...VALUES, sender_domain: '", "level": "critical' }
        await runActions([MAIN, SMS], { message, headers: HEADERS, values, env: ENV, fetch })
        expect(await requests[0]!.json()).toEqual({ title: '482913 ", "level": "critical', level: 'high' })
    })

    it('skips a webhook whose body needs a param the model did not fill', async () => {
        const { message } = fakeMessage()
        const { fetch, requests } = fakeFetch()
        const { code: _, ...values } = VALUES
        const outcome = await runActions([MAIN, SMS], { message, headers: HEADERS, values, env: ENV, fetch })
        expect(outcome.webhooks).toEqual([{ name: 'sms', status: 'skipped', error: 'no value for {code}' }])
        expect(requests).toHaveLength(0)
    })

    describe('a failed webhook is reported, not thrown, and others still run', () => {
        it.each(['通知', 'nr_secret\n'])('names the header whose value from the environment is %j, before sending', async (token) => {
            const { message } = fakeMessage()
            const { fetch, requests } = fakeFetch()
            const result = await runActions([SMS], { message, fetch, headers: HEADERS, values: VALUES, env: { NOTIFY_TOKEN: token } })
            expect(result.webhooks).toEqual([{ name: 'sms', status: 'failed', error: 'the Authorization header value is not valid' }])
            expect(requests).toHaveLength(0)
        })
        it.each(['8443', 'abc'])('validates the expanded webhook port %s before sending', async (port) => {
            const { message } = fakeMessage()
            const { fetch, requests } = fakeFetch()
            const hook = { ...SMS, url: 'https://notify.example.com:${PORT}/hook' }
            const result = await runActions([hook], { message, fetch, headers: HEADERS, values: VALUES, env: { ...ENV, PORT: port } })
            if (port === '8443') {
                expect(requests.map(request => request.url)).toEqual(['https://notify.example.com:8443/hook'])
                expect(result.webhooks[0]?.status).toBe('sent')
            } else {
                expect(requests).toHaveLength(0)
                expect(result.webhooks[0]).toEqual({ name: 'sms', status: 'failed', error: 'the url is not valid' })
            }
        })
        // A variable written as a JSON number in the Worker's config arrives as a number
        it('fills a reference from a numeric variable', async () => {
            const { message } = fakeMessage()
            const { fetch, requests } = fakeFetch()
            const hook = { ...SMS, url: 'https://notify.example.com:${PORT}/hook' }
            const result = await runActions([hook], { message, fetch, headers: HEADERS, values: VALUES, env: { ...ENV, PORT: 8443 } })
            expect(requests.map(request => request.url)).toEqual(['https://notify.example.com:8443/hook'])
            expect(result.webhooks).toEqual([{ name: 'sms', status: 'sent' }])
        })
        it.each([true, { get: () => null }, null])('says so when a variable is neither text nor a number: %j', async (value) => {
            const { message } = fakeMessage()
            const { fetch, requests } = fakeFetch()
            const result = await runActions([SMS], { message, fetch, headers: HEADERS, values: VALUES, env: { NOTIFY_TOKEN: value } })
            expect(result.webhooks).toEqual([{ name: 'sms', status: 'failed', error: 'NOTIFY_TOKEN is not a string or a number' }])
            expect(requests).toHaveLength(0)
        })
        // The status line is the answer: a body that cannot be drained afterwards does not undo it
        it('counts a webhook as sent once it answered 2xx, even if discarding the body fails', async () => {
            const { message } = fakeMessage()
            const body = new ReadableStream({ cancel() { throw new Error('connection reset') } })
            const { fetch } = fakeFetch(() => new Response(body, { status: 200 }))
            const result = await runActions([SMS], { message, headers: HEADERS, values: VALUES, env: ENV, fetch })
            expect(result.webhooks).toEqual([{ name: 'sms', status: 'sent' }])
        })

        it('keeps an expanded URL out of transport diagnostics', async () => {
            const { message } = fakeMessage()
            const { fetch } = fakeFetch(request => { throw new Error(request.url) })
            const action = { ...SMS, url: 'https://notify.example.com/${NOTIFY_TOKEN}' }
            const result = await runActions([action], { message, headers: HEADERS, values: VALUES, env: ENV, fetch })
            expect(result.webhooks).toEqual([{ name: 'sms', status: 'failed', error: 'request_failed' }])
        })
        const other: Action = { ...SMS, name: 'other', url: 'https://hooks.example.com/other', headers: {} }
        const failingNotify = (respond: () => Response) => (request: Request) =>
            new URL(request.url).hostname === 'notify.example.com' ? respond() : new Response(null, { status: 204 })

        it.each([
            ['an HTTP error', {}, () => new Response('down', { status: 502 }), 'HTTP 502'],
            ['a redirect', {}, () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example' } }), 'HTTP 302'],
            ['a missing environment variable', { NOTIFY_TOKEN: undefined }, undefined, 'NOTIFY_TOKEN is not set'],
        ])('on %s', async (_, env, respond, error) => {
            const { message } = fakeMessage()
            const { fetch, requests } = fakeFetch(respond === undefined ? undefined : failingNotify(respond))
            const outcome = await runActions([MAIN, SMS, other], { message, headers: HEADERS, values: VALUES, env: { ...ENV, ...env }, fetch })
            expect(outcome.webhooks).toEqual([
                { name: 'sms', status: 'failed', error },
                { name: 'other', status: 'sent' },
            ])
            expect(requests.map((request) => request.url)).toContain('https://hooks.example.com/other')
        })

        it('on a url from the environment that is not https', async () => {
            const { message } = fakeMessage()
            const { fetch, requests } = fakeFetch()
            const action: Action = { ...SMS, url: '${NOTIFY_URL}' }
            const outcome = await runActions([MAIN, action], { message, headers: HEADERS, values: VALUES, env: { ...ENV, NOTIFY_URL: 'http://notify.example.com' }, fetch })
            expect(outcome.webhooks).toEqual([{ name: 'sms', status: 'failed', error: 'the url is not https' }])
            expect(requests).toHaveLength(0)
        })

        it('on a url from the environment that includes a username or password', async () => {
            const { message } = fakeMessage()
            const { fetch, requests } = fakeFetch()
            const action: Action = { ...SMS, url: '${NOTIFY_URL}' }
            const env = { ...ENV, NOTIFY_URL: 'https://user:pass@notify.example.com/hook' }
            const outcome = await runActions([MAIN, action], { message, headers: HEADERS, values: VALUES, env, fetch })
            expect(outcome.webhooks).toEqual([{ name: 'sms', status: 'failed', error: 'the url includes a username or password' }])
            expect(requests).toHaveLength(0)
        })
    })
})

describe('render', () => {
    it('fills placeholders in every string, leaving other values and stray braces alone', () => {
        const body = { a: '{tag}-{tag}', b: [1, true, '{code}'], c: { d: '{not a placeholder} {}' } }
        expect(render(body, VALUES)).toEqual({ body: { a: 'otp-otp', b: [1, true, '482913'], c: { d: '{not a placeholder} {}' } }, missing: [] })
    })

    it('treats a param named like an inherited property as missing when it has no value', () => {
        expect(render({ a: '{constructor}' }, { tag: 'otp' })).toEqual({ body: null, missing: ['constructor'] })
        expect(render({ a: '{constructor}' }, { constructor: 'x' })).toEqual({ body: { a: 'x' }, missing: [] })
    })

    it('names the placeholders it has no value for', () => {
        expect(render({ a: '{code} {x}', b: ['{x}'] }, { tag: 'otp' })).toEqual({ body: null, missing: ['code', 'x'] })
    })
})
