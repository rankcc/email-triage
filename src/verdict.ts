import type { Config, Tag } from './config'
import type { Built } from './prompt'

export interface Verdict {
    tag: Tag
    // Params accepted under the chosen tag's extraction settings
    params: Record<string, string>
    reason: string
    // Params the model filled with text that is not in the mail
    dropped: string[]
}

export class VerdictError extends Error {}

export function readVerdict(text: string, config: Config, shown: Built['shown']): Verdict {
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
    const dropped: string[] = []
    for (const [param, { verbatim }] of Object.entries(tag.params)) {
        const value = Object.hasOwn(values, param) ? values[param] : undefined
        if (typeof value !== 'string') continue
        const trimmed = value.trim()
        if (trimmed === '') continue
        if (!verbatim || shown.subject.includes(trimmed) || shown.body.includes(trimmed)) kept[param] = trimmed
        else dropped.push(param)
    }
    return { tag, params: kept, reason: typeof reason === 'string' ? reason : '', dropped }
}
