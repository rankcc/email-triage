import { afterEach, describe, expect, it, vi } from 'vitest'
import example from '../email-triage.example.toml?raw'
import { createWorker } from '../src/worker'
import { mime, stream } from './mime'

afterEach(() => {
    vi.restoreAllMocks()
})

describe('the deployed handler', () => {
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
            rawSize: 100,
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
