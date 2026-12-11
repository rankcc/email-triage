import OpenAI from 'openai'
import type { LlmConfig } from '../config'
import { MAX_RETRIES, MAX_TOKENS, type Model, ModelError, TIMEOUT_MS, type Transport } from './index'

type Effort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export function openai(llm: LlmConfig, { apiKey, fetch }: Transport): Model {
    const client = new OpenAI({ apiKey, fetch, timeout: TIMEOUT_MS, maxRetries: MAX_RETRIES })
    return {
        async generate(prompt) {
            const response = await client.responses.create({
                model: llm.model,
                instructions: prompt.system,
                input: prompt.user,
                text: { format: { type: 'json_schema', name: 'triage', schema: prompt.schema, strict: true } },
                // Models without reasoning reject the setting, so it is sent only when configured
                ...(llm.effort !== undefined && { reasoning: { effort: llm.effort as Effort } }),
                max_output_tokens: MAX_TOKENS,
                // Responses are kept by default; mail has no reason to stay there
                store: false,
            })
            if (response.status !== 'completed') {
                throw new ModelError(`the model stopped early: ${response.incomplete_details?.reason ?? response.status}`)
            }

            const parts = response.output.flatMap((item) => (item.type === 'message' ? item.content : []))
            if (parts.some((part) => part.type === 'refusal')) throw new ModelError('the model declined: refusal')
            const text = parts.flatMap((part) => (part.type === 'output_text' ? [part.text] : [])).join('')
            if (text === '') throw new ModelError('the model answered without text')
            return text
        },
    }
}
