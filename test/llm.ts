import type { Prompt } from '../src/prompt'

export const PROMPT: Prompt = {
    system: 'system text',
    user: 'user text',
    schema: { type: 'object', properties: { tag: { type: 'string', enum: ['otp'] } }, required: ['tag'], additionalProperties: false },
}

// Records each request an SDK makes and answers with the given JSON bodies in turn
export function fakeFetch(...bodies: { status?: number; json: unknown }[]) {
    const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = []
    const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const request = new Request(input, init)
        requests.push({ url: request.url, headers: request.headers, body: await request.json() })
        const next = bodies[Math.min(requests.length, bodies.length) - 1]!
        return Response.json(next.json, { status: next.status ?? 200, headers: { 'x-should-retry': 'false' } })
    }
    return { fetch, requests }
}
