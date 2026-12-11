import type { LlmConfig } from '../config'
import type { Prompt } from '../prompt'
import { anthropic } from './anthropic'
import { openai } from './openai'

// A provider only carries the prompt there and the answer back; reading the answer is
// shared, so both providers are held to the same checks
export interface Model {
    generate(prompt: Prompt): Promise<string>
}

export type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export interface Transport {
    apiKey: string
    fetch: Fetch
}

export class ModelError extends Error {}

// The mail waits on the answer while the sending server holds the connection open
export const TIMEOUT_MS = 60_000
export const MAX_RETRIES = 1
// Thinking counts toward the limit on models that always think
export const MAX_TOKENS = 8192

const PROVIDERS = {
    anthropic: { key: 'ANTHROPIC_API_KEY', create: anthropic },
    openai: { key: 'OPENAI_API_KEY', create: openai },
} as const

export function createModel(llm: LlmConfig, env: Record<string, unknown>, fetch: Fetch): Model {
    const provider = PROVIDERS[llm.provider]
    const apiKey = env[provider.key]
    if (typeof apiKey !== 'string' || apiKey === '') throw new ModelError(`${provider.key} is not set`)
    // Both SDKs stop their per-attempt timer when fetch resolves. Keep the network
    // read inside that deadline so a stalled JSON body is aborted and can be retried.
    const fetchJsonResponse: Fetch = async (input, init) => {
        const response = await fetch(input, init)
        if (response.body === null) return response
        return new Response(await response.arrayBuffer(), response)
    }
    return provider.create(llm, { apiKey, fetch: fetchJsonResponse })
}
