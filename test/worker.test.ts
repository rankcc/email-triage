import { afterEach, describe, expect, it, vi } from 'vitest'
import example from '../email-triage.example.toml?raw'
import { createWorker } from '../src/worker'
import { mime, stream } from './mime'

afterEach(() => {
    vi.restoreAllMocks()
})

describe('the deployed handler', () => {
    it('rejects a message that cannot be forwarded', async () => {
        const message = {
            canBeForwarded: false, from: 'bounce@example.org', to: 'me@example.net',
            headers: new Headers({ From: 'Sender <hello@example.org>', Subject: 'Hi' }),
            get raw() { throw new Error('unexpected body read') },
            forward: vi.fn(),
            setReject: vi.fn(),
        }
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
        await createWorker(example).email!(message as unknown as ForwardableEmailMessage, {} as Env, {} as ExecutionContext)
        expect(message.setReject).toHaveBeenCalledTimes(1)
        expect(logged).toHaveBeenCalledWith(expect.objectContaining({ error: 'unforwardable', sender_domain: 'example.org' }))
        expect(message.forward).not.toHaveBeenCalled()
    })

    it('rejects a broken config when built, before any mail arrives', () => {
        expect(() => createWorker('default_tag = "inbox"')).toThrow('llm is required')
    })

    it('handles mail with the runtime fetch, a fresh nonce and the console as log', async () => {
        const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
            const body = (await new Request(input, init).json()) as { input: string }
            expect(body.input).toMatch(/^EMAIL-[0-9a-f-]{36}$/m)
            const text = '{"reason":"Plain mail.","tag":"inbox","params":{"code":null}}'
            return Response.json({
                id: 'resp_1',
                object: 'response',
                created_at: 1_765_000_000,
                status: 'completed',
                model: 'gpt-6-luna',
                output: [{ type: 'message', id: 'msg_1', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }],
                incomplete_details: null,
                error: null,
            })
        })
        const logged = vi.spyOn(console, 'log').mockImplementation(() => {})

        const forwards: string[] = []
        let id: string | null | undefined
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
                id = headers?.get('x-triage-id')
                return { messageId: 'm' }
            },
            reply: async () => ({ messageId: 'r' }),
        } as unknown as ForwardableEmailMessage

        // The handler never defers work: ctx.waitUntil would hold back the SMTP reply anyway
        const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext
        await createWorker(example).email!(message, { OPENAI_API_KEY: 'sk-test' } as unknown as Env, ctx)

        expect(fetched).toHaveBeenCalledTimes(1)
        expect(forwards).toEqual(['me@example.com inbox; by=llm; model=gpt-6-luna'])
        expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
        expect(logged).toHaveBeenCalledWith(expect.objectContaining({ message: 'inbox by llm', sender_domain: 'github.com', triage_id: id }))
    })
})
