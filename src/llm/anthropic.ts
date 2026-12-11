import Anthropic from '@anthropic-ai/sdk'
import type { LlmConfig } from '../config'
import { MAX_RETRIES, MAX_TOKENS, type Model, ModelError, TIMEOUT_MS, type Transport } from './index'

type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export function anthropic(llm: LlmConfig, { apiKey, fetch }: Transport): Model {
    const client = new Anthropic({ apiKey, fetch, timeout: TIMEOUT_MS, maxRetries: MAX_RETRIES })
    return {
        async generate(prompt) {
            // The SDK's per-attempt timer does not include a Retry-After delay.
            const deadline = new AbortController()
            const timer = setTimeout(() => deadline.abort(), TIMEOUT_MS)
            const response = await client.beta.messages.create({
                model: llm.model,
                max_tokens: MAX_TOKENS,
                system: prompt.system,
                messages: [{ role: 'user', content: prompt.user }],
                // The config only admits the efforts this provider takes
                output_config: { ...(llm.effort !== undefined && { effort: llm.effort as Effort }), format: { type: 'json_schema', schema: prompt.schema } },
                // A safety decline is retried on another model; on models without a
                // fallback the request just runs alone
                betas: ['server-side-fallback-2026-07-01'],
                fallbacks: 'default',
            }, { signal: deadline.signal }).finally(() => clearTimeout(timer))
            if (response.stop_reason === 'refusal') throw new ModelError('the model declined: refusal')
            if (response.stop_reason !== 'end_turn') throw new ModelError(`the model stopped early: ${response.stop_reason}`)

            // Text before a fallback block is the declining model's, cut off mid-answer
            const answer = response.content.slice(response.content.findLastIndex((block) => block.type === 'fallback') + 1)
            const text = answer.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
            if (text === '') throw new ModelError('the model answered without text')
            return text
        },
    }
}
