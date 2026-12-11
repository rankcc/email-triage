import { ENV_REF, type Json, type JsonTable, PLACEHOLDER } from './config'

// Fills {placeholders} inside strings only, so mail text lands in JSON string values and
// can never change the body's structure
export function render(body: JsonTable, values: Record<string, string>): { body: JsonTable | null; missing: string[] } {
    const missing = new Set<string>()
    const fill = (value: Json): Json => {
        if (typeof value === 'string') {
            return value.replaceAll(PLACEHOLDER, (placeholder, name: string) => {
                // Own properties only: {constructor} must not find Object's
                const filled = Object.hasOwn(values, name) ? values[name] : undefined
                if (filled === undefined) missing.add(name)
                return filled ?? placeholder
            })
        }
        if (Array.isArray(value)) return value.map(fill)
        if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item)]))
        return value
    }
    const filled = fill(body) as JsonTable
    return missing.size > 0 ? { body: null, missing: [...missing] } : { body: filled, missing: [] }
}

export class MissingEnv extends Error {}

export function expandEnv(text: string, env: Record<string, unknown>): string {
    return text.replaceAll(ENV_REF, (_, name: string) => {
        const value = env[name]
        if (typeof value === 'string') return value
        // A variable written as a JSON number in the Worker's config arrives as a number
        if (typeof value === 'number') return String(value)
        throw new MissingEnv(value === undefined ? `${name} is not set` : `${name} is not a string or a number`)
    })
}
