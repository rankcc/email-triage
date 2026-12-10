import { afterEach, describe, expect, it, vi } from 'vitest'
import example from '../email-triage.example.toml?raw'
import { createWorker } from '../src/worker'
import { mime, stream } from './mime'

afterEach(() => {
    vi.restoreAllMocks()
})

describe('the deployed handler', () => {
    // forward() would fail on every retry, so the model is not asked and the failure is logged like any other
    it('fails delivery of a message that cannot be forwarded, without reading it', async () => {
        const message = {
            canBeForwarded: false, from: 'bounce@example.org', to: 'me@example.net',
            headers: new Headers({ From: 'Sender <hello@example.org>', Subject: 'Hi' }),
            get raw() { throw new Error('unexpected body read') },
            forward: vi.fn(),
        }
        const fetched = vi.spyOn(globalThis, 'fetch')
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
        await expect(createWorker(example).email!(message as unknown as ForwardableEmailMessage, {} as Env, {} as ExecutionContext))
            .rejects.toThrow('unforwardable')
        expect(logged).toHaveBeenCalledWith({ message: 'unforwardable', error: 'unforwardable', sender_domain: 'example.org' })
        expect(fetched).not.toHaveBeenCalled()
        expect(message.forward).not.toHaveBeenCalled()
    })

    it('rejects a broken config when built, before any mail arrives', () => {
        expect(() => createWorker('default_tag = "inbox"')).toThrow('llm is required')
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
        expect(forwards).toEqual(['me@example.com inbox; by=llm'])
        expect(logged).toHaveBeenCalledWith(expect.objectContaining({ message: 'inbox by llm', sender_domain: 'github.com' }))
    })
})
