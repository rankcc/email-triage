import { parse } from 'smol-toml'

export type Json = string | number | boolean | Json[] | JsonTable
export type JsonTable = { [key: string]: Json }

export type Provider = 'anthropic' | 'openai'

export interface LlmConfig {
    provider: Provider
    model: string
    effort?: string
    context?: string
    maxBodyChars: number
}

export interface ForwardAction {
    name: string
    type: 'forward'
    to: string
}

export interface WebhookAction {
    name: string
    type: 'webhook'
    url: string
    headers: Record<string, string>
    body: JsonTable
}

export type Action = ForwardAction | WebhookAction

export interface Tag {
    name: string
    description: string
    params: Record<string, { description: string; verbatim: boolean }>
    actions: Action[]
}

export interface Config {
    unforwardableWebhook?: WebhookAction
    mode: 'tag' | 'route'
    default: Tag
    llm: LlmConfig
    tags: Tag[]
}

export class ConfigError extends Error {}

// Placeholders filled from the mail itself, next to the params the model extracts
export const BUILT_INS = ['tag', 'from', 'sender_domain', 'subject', 'to'] as const

// Tag names go into the X-Triage header and the model's enum, so they stay short and plain
const NAME = /^[a-z][a-z0-9_-]{0,31}$/
const PARAM = /^[a-z][a-z0-9_]{0,31}$/
const MAILBOX_ATOM = /^[^\s\p{Cc}\p{Cs}()<>\[\]:;@\\,."]+$/u
const QUOTED_LOCAL = /^"(?:[^"\\\p{Cc}\p{Cs}]|\\[\x20-\x7e])*"$/u
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
export const PLACEHOLDER = /\{([a-z][a-z0-9_]*)\}/g
export const ENV_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g
// Near misses of the two forms above, which would otherwise be sent as written
const BROKEN_REF = /\$\{(?![A-Za-z_][A-Za-z0-9_]*\})/
const BROKEN_PLACEHOLDER = /\{(?![a-z][a-z0-9_]*\})\s*[A-Za-z_][\w-]*\s*\}/
// HTTP's token characters (RFC 9110); fetch rejects any other name on every run
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

export function isHeaderValue(value: string): boolean {
    // workerd accepts Unicode as UTF-8. HTTP field values allow HTAB, printable bytes and obs-text.
    return !/[^\t\x20-\x7e\x80-\xff]/.test(value)
}

const EFFORTS: Record<Provider, readonly string[]> = {
    anthropic: ['low', 'medium', 'high', 'xhigh', 'max'],
    openai: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
}

const DEFAULT_MAX_BODY_CHARS = 20_000

type Table = Record<string, unknown>

// What each webhook's body asks for, by placeholder, with where it is first used
type Placeholders = Map<string, string>

export function parseConfig(source: string): Config {
    let root: Table
    try {
        root = parse(source)
    } catch (error) {
        throw new ConfigError(`invalid TOML: ${(error as Error).message}`)
    }
    onlyKeys(root, ['mode', 'default', 'llm', 'actions', 'tags', 'unforwardable_webhook'], '')

    const mode = root.mode
    if (mode === undefined) fail('mode is required: "tag" or "route"')
    if (mode !== 'tag' && mode !== 'route') fail('mode must be "tag" or "route"')

    const llm = readLlm(root.llm)
    const actions = readActions(root.actions)
    const tags = readTags(root.tags, actions)
    if (llm.provider === 'anthropic' && new Set(tags.flatMap(tag => Object.keys(tag.params))).size > 16) {
        fail('anthropic supports at most 16 distinct extraction params across all tags')
    }

    if (root.default === undefined) fail('default is required')
    const fallback = tags.find((tag) => tag.name === root.default)
    if (fallback === undefined) fail(`default: no tag ${JSON.stringify(root.default)}`)
    if (mode === 'tag' && tags.length > 1) {
        for (const action of fallback.actions) {
            for (const [name, used] of actions.get(action.name)!.placeholders) {
                if (Object.hasOwn(fallback.params, name)) fail(`${used}: {${name}} is unavailable on other tags in tag mode`)
            }
        }
    }

    const config: Config = { mode, default: fallback, llm, tags }
    if (root.unforwardable_webhook !== undefined) {
        const hook = typeof root.unforwardable_webhook === 'string' ? actions.get(root.unforwardable_webhook) : undefined
        if (hook?.action.type !== 'webhook') fail('unforwardable_webhook must name a webhook action')
        for (const [name, used] of hook.placeholders) {
            if (name === 'tag' || !(BUILT_INS as readonly string[]).includes(name)) {
                fail(`${used}: {${name}} is unavailable for unforwardable_webhook`)
            }
        }
        config.unforwardableWebhook = hook.action
    }

    // An action nothing runs is usually one left out of a tag's list, which would otherwise pass in silence
    const used = new Set<Action>([...tags.flatMap((tag) => tag.actions), ...(config.unforwardableWebhook ? [config.unforwardableWebhook] : [])])
    for (const [name, { action }] of actions) {
        if (!used.has(action)) fail(`actions.${name} is not used by any tag`)
    }
    return config
}

function readLlm(value: unknown): LlmConfig {
    if (value === undefined) fail('llm is required')
    if (!isTable(value)) fail('llm must be a table')
    onlyKeys(value, ['provider', 'model', 'effort', 'context', 'max_body_chars'], 'llm')

    const provider = value.provider
    if (provider !== 'anthropic' && provider !== 'openai') fail('llm.provider must be "anthropic" or "openai"')
    if (typeof value.model !== 'string' || value.model === '') fail('llm.model is required')

    const llm: LlmConfig = { provider, model: value.model, maxBodyChars: DEFAULT_MAX_BODY_CHARS }
    if (value.effort !== undefined) {
        if (typeof value.effort !== 'string' || !EFFORTS[provider].includes(value.effort)) {
            fail(`llm.effort must be one of ${EFFORTS[provider].join(', ')} for ${provider}`)
        }
        llm.effort = value.effort
    }
    if (value.context !== undefined) {
        if (typeof value.context !== 'string') fail('llm.context must be a string')
        llm.context = value.context
    }
    if (value.max_body_chars !== undefined) {
        if (typeof value.max_body_chars !== 'number' || !Number.isInteger(value.max_body_chars) || value.max_body_chars < 1) {
            fail('llm.max_body_chars must be a positive integer')
        }
        llm.maxBodyChars = value.max_body_chars
    }
    return llm
}

export function asciiMailboxDomain(domain: string): string {
    if (/[^\x00-\x7f]/.test(domain) || /(?:^|\.)xn--/i.test(domain)) {
        return new URL('https://' + domain).hostname
    }
    return domain.toLowerCase()
}

function isForwardAddress(address: string): boolean {
    const at = address.lastIndexOf('@')
    if (at <= 0) return false
    const local = address.slice(0, at)
    const localBytes = new TextEncoder().encode(local).length
    if (localBytes > 64 || !(QUOTED_LOCAL.test(local) || local.split('.').every(atom => MAILBOX_ATOM.test(atom)))) return false

    const domain = address.slice(at + 1)
    if (!domain.includes('.') || !/^[\p{L}\p{M}\p{N}.-]+$/u.test(domain)) return false
    // The DNS label limit applies to the ASCII form of internationalized domains.
    try {
        const ascii = asciiMailboxDomain(domain)
        return localBytes + 1 + ascii.length <= 254 && ascii.split('.').every(label => DOMAIN_LABEL.test(label))
    } catch {
        return false
    }
}

function readActions(value: unknown): Map<string, { action: Action; placeholders: Placeholders }> {
    const actions = new Map<string, { action: Action; placeholders: Placeholders }>()
    if (value === undefined) return actions
    if (!isTable(value)) fail('actions must be a table of [actions.<name>] entries')

    for (const [name, entry] of Object.entries(value)) {
        const where = `actions.${name}`
        if (!NAME.test(name)) fail(`actions: name ${JSON.stringify(name)} must match ${NAME}`)
        if (!isTable(entry)) fail(`${where} must be a table`)

        if (entry.type === 'forward') {
            onlyKeys(entry, ['type', 'to'], where)
            if (typeof entry.to === 'string' && entry.to.endsWith(',')) fail(`${where}.to must be an email address without a trailing comma`)
            if (typeof entry.to !== 'string' || !isForwardAddress(entry.to)) fail(`${where}.to must be an email address`)
            actions.set(name, { action: { name, type: 'forward', to: entry.to }, placeholders: new Map() })
        } else if (entry.type === 'webhook') {
            onlyKeys(entry, ['type', 'url', 'headers', 'body'], where)
            const placeholders: Placeholders = new Map()
            actions.set(name, { action: readWebhook(name, entry, where, placeholders), placeholders })
        } else {
            fail(`${where}.type must be "forward" or "webhook"`)
        }
    }
    return actions
}

function readWebhook(name: string, entry: Table, where: string, placeholders: Placeholders): WebhookAction {
    if (typeof entry.url !== 'string' || entry.url === '') fail(`${where}.url is required`)
    noPlaceholders(entry.url, `${where}.url`)
    wholeRefs(entry.url, `${where}.url`)
    // A reference at the start can supply the entire URL. Elsewhere "1" stands in for it, being
    // valid as a host, a port and a path. The expanded value is checked again before sending.
    if (entry.url.search(ENV_REF) !== 0 && !isHttps(entry.url.replaceAll(ENV_REF, '1'))) {
        fail(`${where}.url must be an https URL`)
    }

    const headers: [string, string][] = []
    if (entry.headers !== undefined) {
        if (!isTable(entry.headers)) fail(`${where}.headers must be a table`)
        for (const [header, text] of Object.entries(entry.headers)) {
            if (!HEADER_NAME.test(header)) fail(`${where}.headers: ${JSON.stringify(header)} is not a valid header name`)
            if (headers.some(([name]) => name.toLowerCase() === header.toLowerCase())) {
                fail(`${where}.headers: ${JSON.stringify(header)} is set twice, since header names ignore case`)
            }
            if (typeof text !== 'string') fail(`${where}.headers.${header} must be a string`)
            if (/[\r\n\0]/.test(text)) fail(`${where}.headers.${header} must be one line`)
            noPlaceholders(text, `${where}.headers.${header}`)
            wholeRefs(text, `${where}.headers.${header}`)
            if (!isHeaderValue(text.replaceAll(ENV_REF, 'x'))) fail(`${where}.headers.${header} is not a valid HTTP header value`)
            headers.push([header, text])
        }
    }

    if (entry.body === undefined) fail(`${where}.body is required`)
    if (!isTable(entry.body)) fail(`${where}.body must be a table`)
    const body = readJson(entry.body, `${where}.body`, placeholders) as JsonTable

    return { name, type: 'webhook', url: entry.url, headers: Object.fromEntries(headers), body }
}

function readJson(value: unknown, where: string, placeholders: Placeholders): Json {
    if (typeof value === 'string') {
        if (value.includes('${')) fail(`${where}: \${...} is only allowed in url and headers`)
        const broken = BROKEN_PLACEHOLDER.exec(value)
        if (broken !== null) fail(`${where}: ${broken[0]} is not a placeholder; names use lowercase letters, digits and _`)
        for (const [, name] of value.matchAll(PLACEHOLDER)) {
            if (!placeholders.has(name!)) placeholders.set(name!, where)
        }
        return value
    }
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value
    if (Array.isArray(value)) return value.map((item, i) => readJson(item, `${where}[${i}]`, placeholders))
    // fromEntries defines own keys; assigning table[key] would turn "__proto__" into a prototype
    if (isTable(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, readJson(item, `${where}.${key}`, placeholders)]))
    fail(`${where} must be a string, number, boolean, array or table`)
}

function readTags(value: unknown, actions: Map<string, { action: Action; placeholders: Placeholders }>): Tag[] {
    if (value === undefined || (Array.isArray(value) && value.length === 0)) fail('tags is required: at least one [[tags]] entry')
    if (!Array.isArray(value)) fail('tags must be an array of [[tags]] entries')

    const tags: Tag[] = []
    value.forEach((entry: unknown, i) => {
        if (!isTable(entry)) fail(`tags[${i}] must be a table`)
        if (entry.tag === undefined) fail(`tags[${i}]: tag is required`)
        if (typeof entry.tag !== 'string' || !NAME.test(entry.tag)) fail(`tags[${i}]: tag must match ${NAME}`)
        if (tags.some((tag) => tag.name === entry.tag)) fail(`tags[${i}]: tag "${entry.tag}" is used twice`)

        const where = `tags[${i}] (${entry.tag})`
        onlyKeys(entry, ['tag', 'description', 'params', 'actions'], where)
        if (typeof entry.description !== 'string' || entry.description.trim() === '') fail(`${where}: description is required`)

        const params = readParams(entry.params, where)
        tags.push({ name: entry.tag, description: entry.description, params, actions: tagActions(entry.actions, entry.tag, params, actions, where) })
    })
    return tags
}

function readParams(value: unknown, where: string): Tag['params'] {
    const params: Tag['params'] = {}
    if (value === undefined) return params
    if (!isTable(value)) fail(`${where}: params must be a table of name = "description"`)
    for (const [name, spec] of Object.entries(value)) {
        if (!PARAM.test(name)) fail(`${where}: param ${JSON.stringify(name)} must match ${PARAM}`)
        if ((BUILT_INS as readonly string[]).includes(name)) fail(`${where}: param "${name}" is built in`)
        let description: unknown = spec
        let verbatim = false
        if (isTable(spec)) {
            onlyKeys(spec, ['description', 'verbatim'], `${where}.params.${name}`)
            description = spec.description
            if (spec.verbatim !== undefined) {
                if (typeof spec.verbatim !== 'boolean') fail(`${where}.params.${name}.verbatim must be a boolean`)
                verbatim = spec.verbatim
            }
        }
        if (typeof description !== 'string' || description.trim() === '') fail(`${where}: param "${name}" needs a description`)
        params[name] = { description, verbatim }
    }
    return params
}

function tagActions(
    value: unknown,
    tag: string,
    params: Tag['params'],
    actions: Map<string, { action: Action; placeholders: Placeholders }>,
    where: string,
): Action[] {
    if (!Array.isArray(value) || value.length === 0) fail(`${where}: actions is required`)

    const resolved: Action[] = []
    for (const name of value) {
        const found = typeof name === 'string' ? actions.get(name) : undefined
        if (found === undefined) fail(`${where}: no action ${JSON.stringify(name)}`)
        if (resolved.includes(found.action)) fail(`${where}: action "${name}" is listed twice`)
        for (const [placeholder, used] of found.placeholders) {
            if (!(BUILT_INS as readonly string[]).includes(placeholder) && !Object.hasOwn(params, placeholder)) {
                fail(`${used}: {${placeholder}} is not a built-in placeholder or a param of tag "${tag}"`)
            }
        }
        resolved.push(found.action)
    }
    if (!resolved.some((action) => action.type === 'forward')) fail(`${where}: needs at least one forward action, or its mail would be lost`)
    return resolved
}

function noPlaceholders(text: string, where: string): void {
    const match = text.replaceAll(ENV_REF, '').match(PLACEHOLDER)
    if (match !== null) fail(`${where}: placeholders such as ${match[0]} are only allowed in body`)
}

function wholeRefs(text: string, where: string): void {
    if (BROKEN_REF.test(text)) fail(`${where}: "\${" must begin a reference such as \${NAME}, named with letters, digits and _`)
}

export function isHttps(url: string): boolean {
    try {
        return new URL(url).protocol === 'https:'
    } catch {
        return false
    }
}

function onlyKeys(table: Table, allowed: readonly string[], where: string): void {
    for (const key of Object.keys(table)) {
        if (!allowed.includes(key)) fail(`${where === '' ? '' : `${where}: `}unknown key ${JSON.stringify(key)}`)
    }
}

// TOML dates parse to Date objects, which are tables to typeof but not to a config
function isTable(value: unknown): value is Table {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null
}

function fail(message: string): never {
    throw new ConfigError(message)
}
