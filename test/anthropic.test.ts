import { describe, expect, it } from 'vitest'
import { createModel, ModelError } from '../src/llm'
import { fakeFetch, PROMPT } from './llm'

const LLM = { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'low', maxBodyChars: 1000 } as const
const ENV = { ANTHROPIC_API_KEY: 'sk-ant-test' }

function message(overrides: Record<string, unknown> = {}) {
    return {
        json: {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-opus-5-5',
            content: [
                { type: 'thinking', thinking: '', signature: 'sig' },
                { type: 'text', text: '{"tag":' },
                { type: 'text', text: '"otp"}' },
            ],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 5 },
            ...overrides,
        },
    }
}

describe('the anthropic model', () => {
    it('asks for JSON in the schema, with fallbacks on and the configured effort', async () => {
        const { fetch, requests } = fakeFetch(message())
        const text = await createModel(LLM, ENV, fetch).generate(PROMPT)

        expect(text).toBe('{"tag":"otp"}')
        expect(requests).toHaveLength(1)
        const [request] = requests
        expect(request!.url).toBe('https://api.anthropic.com/v1/messages')
        expect(request!.headers.get('authorization')).toBe('Bearer sk-ant-test')
        expect(request!.headers.get('anthropic-beta')).toBe('server-side-fallback-2026-07-01')
        expect(request!.body).toEqual({
            model: 'claude-opus-5-5',
            max_tokens: 8192,
            system: 'system text',
            messages: [{ role: 'user', content: 'user text' }],
            output_config: { effort: 'low', format: { type: 'json_schema', schema: PROMPT.schema } },
            fallbacks: 'default',
        })
    })

    it("leaves the effort to the model's default when none is set", async () => {
        const { fetch, requests } = fakeFetch(message())
        await createModel({ provider: 'anthropic', model: 'claude-opus-5-5', maxBodyChars: 1000 }, ENV, fetch).generate(PROMPT)
        expect(requests[0]!.body.output_config).toEqual({ format: { type: 'json_schema', schema: PROMPT.schema } })
    })

    it.each([
        ['refusal', 'the model declined: refusal'],
        ['max_tokens', 'the model stopped early: max_tokens'],
    ])('fails when the model stops with %s', async (stop, error) => {
        const { fetch } = fakeFetch(message({ stop_reason: stop }))
        await expect(createModel(LLM, ENV, fetch).generate(PROMPT)).rejects.toThrow(new ModelError(error))
    })

    it('reads only the answer of the model that took over after a decline', async () => {
        const handover = { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-5' }, trigger: { type: 'refusal', category: 'cyber' } }
        const content = [{ type: 'text', text: '{"reason":"cut sh' }, handover, { type: 'text', text: '{"tag":' }, { type: 'text', text: '"otp"}' }]
        const { fetch } = fakeFetch(message({ content }))
        expect(await createModel(LLM, ENV, fetch).generate(PROMPT)).toBe('{"tag":"otp"}')
    })

    it('fails on an answer without text', async () => {
        const { fetch } = fakeFetch(message({ content: [] }))
        await expect(createModel(LLM, ENV, fetch).generate(PROMPT)).rejects.toThrow(new ModelError('the model answered without text'))
    })

    it('passes API errors on', async () => {
        const { fetch } = fakeFetch({ status: 401, json: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } })
        await expect(createModel(LLM, ENV, fetch).generate(PROMPT)).rejects.toThrow(/401/)
    })

    it('needs its API key', () => {
        const { fetch } = fakeFetch(message())
        expect(() => createModel(LLM, {}, fetch)).toThrow(new ModelError('ANTHROPIC_API_KEY is not set'))
    })
})
