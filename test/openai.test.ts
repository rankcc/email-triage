import { describe, expect, it } from 'vitest'
import { createModel, ModelError } from '../src/llm'
import { fakeFetch, PROMPT } from './llm'

const LLM = { provider: 'openai', model: 'gpt-test', effort: 'low', maxBodyChars: 1000 } as const
const ENV = { OPENAI_API_KEY: 'sk-test' }

function response(overrides: Record<string, unknown> = {}, content: unknown[] = [{ type: 'output_text', text: '{"tag":"otp"}', annotations: [] }]) {
    return {
        json: {
            id: 'resp_1',
            object: 'response',
            created_at: 1_765_000_000,
            status: 'completed',
            model: 'gpt-test',
            output: [
                { type: 'reasoning', id: 'rs_1', summary: [] },
                { type: 'message', id: 'msg_1', status: 'completed', role: 'assistant', content },
            ],
            incomplete_details: null,
            error: null,
            ...overrides,
        },
    }
}

describe('the openai model', () => {
    it('asks for strict JSON in the schema, without storing the mail', async () => {
        const { fetch, requests } = fakeFetch(response())
        const text = await createModel(LLM, ENV, fetch).generate(PROMPT)

        expect(text).toBe('{"tag":"otp"}')
        expect(requests).toHaveLength(1)
        const [request] = requests
        expect(request!.url).toBe('https://api.openai.com/v1/responses')
        expect(request!.headers.get('authorization')).toBe('Bearer sk-test')
        expect(request!.body).toEqual({
            model: 'gpt-test',
            instructions: 'system text',
            input: 'user text',
            text: { format: { type: 'json_schema', name: 'triage', schema: PROMPT.schema, strict: true } },
            reasoning: { effort: 'low' },
            max_output_tokens: 8192,
            store: false,
        })
    })

    it('sends no reasoning settings when no effort is set, for models without reasoning', async () => {
        const { fetch, requests } = fakeFetch(response())
        await createModel({ provider: 'openai', model: 'gpt-test', maxBodyChars: 1000 }, ENV, fetch).generate(PROMPT)
        expect(requests[0]!.body).not.toHaveProperty('reasoning')
    })

    it('fails on an incomplete response', async () => {
        const { fetch } = fakeFetch(response({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }))
        await expect(createModel(LLM, ENV, fetch).generate(PROMPT)).rejects.toThrow(new ModelError('the model stopped early: max_output_tokens'))
    })

    it('fails on a refusal', async () => {
        const { fetch } = fakeFetch(response({}, [{ type: 'refusal', refusal: 'no' }]))
        await expect(createModel(LLM, ENV, fetch).generate(PROMPT)).rejects.toThrow(new ModelError('the model declined: refusal'))
    })

    it('fails on an answer without text', async () => {
        const { fetch } = fakeFetch(response({}, []))
        await expect(createModel(LLM, ENV, fetch).generate(PROMPT)).rejects.toThrow(new ModelError('the model answered without text'))
    })

    it('passes API errors on', async () => {
        const { fetch } = fakeFetch({ status: 401, json: { error: { message: 'Incorrect API key', type: 'invalid_request_error' } } })
        await expect(createModel(LLM, ENV, fetch).generate(PROMPT)).rejects.toThrow(/401/)
    })

    it('needs its API key', () => {
        const { fetch } = fakeFetch(response())
        expect(() => createModel(LLM, {}, fetch)).toThrow(new ModelError('OPENAI_API_KEY is not set'))
    })
})
