import { afterEach, describe, expect, it, vi } from 'vitest'
import example from '../email-triage.example.toml?raw'
import { createWorker } from '../src/worker'
import { mime, stream } from './mime'

afterEach(() => {
    vi.restoreAllMocks()
})

describe('the deployed handler', () => {
    describe('when the message cannot be forwarded', () => {
        const source = 'unforwardable_webhook = "notice"\n' + example + `
[actions.notice]
type = "webhook"
url = "https://notify.example.com/blocked"
body = { subject = "{subject}", sender = "{from}", domain = "{sender_domain}", recipient = "{to}" }
`
        function blocked() {
            return {
                canBeForwarded: false, from: 'bounce@example.org', to: 'me@example.net',
                headers: new Headers({ From: 'Sender <hello@example.org>', Subject: '=?UTF-8?B?Q2Fmw6k=?=' }),
                get raw() { throw new Error('unexpected body read') },
                forward: vi.fn(),
            }
        }
        const ctx = {} as ExecutionContext
        const env = { ANTHROPIC_API_KEY: 'sk-test' } as Env

        it('notifies with headers alone and completes after a successful webhook', async () => {
            const message = blocked()
            const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
                expect(String(input)).toBe('https://notify.example.com/blocked')
                expect(JSON.parse(String(init?.body))).toEqual({ subject: 'Café', sender: 'hello@example.org', domain: 'example.org', recipient: 'me@example.net' })
                return new Response(null, { status: 204 })
            })
            const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
            await createWorker(source).email!(message as unknown as ForwardableEmailMessage, env, ctx)
            expect(fetched).toHaveBeenCalledTimes(1)
            expect(message.forward).not.toHaveBeenCalled()
            expect(warned).toHaveBeenCalledWith({ message: 'unforwardable', sender_domain: 'example.org', webhooks: [{ name: 'notice', status: 'sent' }] })
        })

        it('holds a long subject in the notification to the length the prompt would show', async () => {
            const message = blocked()
            message.headers.set('Subject', 'S'.repeat(600))
            const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
            vi.spyOn(console, 'warn').mockImplementation(() => {})
            await createWorker(source).email!(message as unknown as ForwardableEmailMessage, env, ctx)
            expect(JSON.parse(String(fetched.mock.calls[0]![1]?.body))).toMatchObject({ subject: 'S'.repeat(512) })
        })

        it.each([false, true])('fails delivery when no notification succeeds (configured=%s)', async (configured) => {
            const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 502 }))
            const message = blocked()
            const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
            await expect(createWorker(configured ? source : example).email!(message as unknown as ForwardableEmailMessage, env, ctx))
                .rejects.toThrow('unforwardable')
            expect(fetched).toHaveBeenCalledTimes(configured ? 1 : 0)
            expect(message.forward).not.toHaveBeenCalled()
            // The sender's domain tells one stuck message from another across the retries
            expect(logged).toHaveBeenCalledWith(expect.objectContaining({ message: 'unforwardable', sender_domain: 'example.org' }))
        })

        it.each(['{tag}', '{code}'])('rejects unavailable notification placeholder %s', placeholder => {
            expect(() => createWorker(source.replace('subject = "{subject}"', `subject = "${placeholder}"`))).toThrow(/unforwardable_webhook/)
        })
        it.each(['inbox', 'absent'])('requires the notification action %s to resolve to a webhook', name => {
            expect(() => createWorker(source.replace('"notice"', `"${name}"`))).toThrow(/must name a webhook/)
        })
    })

    it('rejects a broken config when built, before any mail arrives', () => {
        expect(() => createWorker('mode = "sort"')).toThrow('mode must be "tag" or "route"')
    })

    it('handles mail with the runtime fetch, a fresh nonce and the console as log', async () => {
        const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
            const body = (await new Request(input, init).json()) as { messages: { content: string }[] }
            expect(body.messages[0]!.content).toMatch(/^EMAIL-[0-9a-f-]{36}$/m)
            return Response.json({
                id: 'msg_1',
                type: 'message',
                role: 'assistant',
                model: 'claude-opus-5-5',
                content: [{ type: 'text', text: '{"reason":"Plain mail.","tag":"inbox","params":{"code":null}}' }],
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: 10, output_tokens: 5 },
            })
        })
        const logged = vi.spyOn(console, 'log').mockImplementation(() => {})

        const forwards: string[] = []
        const message = {
            from: 'a@example.org',
            to: 'me@example.net',
            raw: stream(mime()),
            rawSize: new TextEncoder().encode(mime()).length,
            headers: new Headers(),
            canBeForwarded: true,
            setReject: () => {},
            forward: async (to: string, headers?: Headers) => {
                forwards.push(`${to} ${headers?.get('x-triage')}`)
                return { messageId: 'm' }
            },
            reply: async () => ({ messageId: 'r' }),
        } as unknown as ForwardableEmailMessage

        // The handler never defers work: ctx.waitUntil would hold back the SMTP reply anyway
        const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext
        await createWorker(example).email!(message, { ANTHROPIC_API_KEY: 'sk-ant-test' } as unknown as Env, ctx)

        expect(fetched).toHaveBeenCalledTimes(1)
        expect(forwards).toEqual(['me@example.com inbox; by=llm; mode=tag'])
        expect(logged).toHaveBeenCalledWith(expect.objectContaining({ message: 'inbox by llm', sender_domain: 'github.com' }))
    })
})
