import type { Config, Tag } from './config'

export interface Verdict {
    tag: Tag
    // Non-empty fields configured for the chosen tag
    params: Record<string, string>
    reason: string
}

export class VerdictError extends Error {}

export function readVerdict(text: string, config: Config): Verdict {
    let answer: unknown
    try {
        answer = JSON.parse(text)
    } catch {
        throw new VerdictError('the answer is not JSON')
    }
    if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) throw new VerdictError('the answer is not a JSON object')

    const { tag: name, reason, params } = answer as Record<string, unknown>
    if (name === undefined) throw new VerdictError('the answer has no tag')
    const tag = config.tags.find((candidate) => candidate.name === name)
    if (tag === undefined) throw new VerdictError('the answer names an unknown tag')

    const values = typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {}
    const kept: Record<string, string> = {}
    for (const param of Object.keys(tag.params)) {
        const value = Object.hasOwn(values, param) ? values[param] : undefined
        if (typeof value !== 'string') continue
        const trimmed = value.trim()
        if (trimmed !== '') kept[param] = trimmed
    }
    return { tag, params: kept, reason: typeof reason === 'string' ? reason : '' }
}
