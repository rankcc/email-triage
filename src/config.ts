import { parse } from 'smol-toml'

export type Json = string | number | boolean | Json[] | JsonTable
export type JsonTable = { [key: string]: Json }

export type Provider = 'anthropic' | 'openai'

export interface LlmConfig {
    provider: Provider
    model: string
    effort?: string
    // The deployment's own instructions, placed in the system prompt as written
    prompt?: string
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
    params: Record<string, string>
    actions: Action[]
}

// Decides a mail's tag from its headers, before the model is asked
export interface Rule {
    name: string
    // Patterns in lower case, where "*" stands for any text. A rule matches when all it has do.
    from?: string
    // The address the mail was delivered to, as {to} is
    to?: string
    subject?: string
    tag: Tag
}

export interface Config {
    defaultTag: Tag
    // Run when a mail was not delivered. Webhooks, since forwarding is what failed.
    errorActions: WebhookAction[]
    llm: LlmConfig
    // In the order they are tried
    rules: Rule[]
    tags: Tag[]
}

export class ConfigError extends Error {}

// Placeholders filled from the mail itself, next to the params the model extracts
export const BUILT_INS = ['tag', 'from', 'sender_domain', 'subject', 'to'] as const
// An error can come before any tag is chosen, so error actions get the headers and the error
const ERROR_PLACEHOLDERS: readonly string[] = ['error', 'detail', 'from', 'sender_domain', 'subject', 'to']

// Tag names go into the X-Triage header and the model's enum, so they stay short and plain
const NAME = /^[a-z][a-z0-9_-]{0,31}$/
const PARAM = /^[a-z][a-z0-9_]{0,31}$/
// One bare address. Whether it works is for Email Routing to say: it must be verified there.
const FORWARD_ADDRESS = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/
// A bare address with "*" allowed anywhere. Without an "@" it could match no address.
const ADDRESS_PATTERN = /^[^\s@,;<>]+@[^\s@,;<>]+$/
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
    onlyKeys(root, ['default_tag', 'error_actions', 'llm', 'actions', 'rules', 'tags'], '')

    const llm = readLlm(root.llm)
    const actions = readActions(root.actions)
    const tags = readTags(root.tags, actions)
    if (llm.provider === 'anthropic' && new Set(tags.flatMap(tag => Object.keys(tag.params))).size > 16) {
        fail('anthropic supports at most 16 distinct extraction params across all tags')
    }

    if (root.default_tag === undefined) fail('default_tag is required')
    const defaultTag = tags.find((tag) => tag.name === root.default_tag)
    if (defaultTag === undefined) fail(`default_tag: no tag ${JSON.stringify(root.default_tag)}`)

    const errorActions = readErrorActions(root.error_actions, actions)
    return { defaultTag, errorActions, llm, rules: readRules(root.rules, tags, actions), tags }
}

function readRules(value: unknown, tags: Tag[], actions: Map<string, { action: Action; placeholders: Placeholders }>): Rule[] {
    if (value === undefined) return []
    if (!Array.isArray(value)) fail('rules must be an array of [[rules]] entries')

    const rules: Rule[] = []
    value.forEach((entry: unknown, i) => {
        if (!isTable(entry)) fail(`rules[${i}] must be a table`)
        if (entry.name === undefined) fail(`rules[${i}]: name is required`)
        if (typeof entry.name !== 'string' || !NAME.test(entry.name)) fail(`rules[${i}]: name must match ${NAME}`)
        if (rules.some((rule) => rule.name === entry.name)) fail(`rules[${i}]: name "${entry.name}" is used twice`)

        const where = `rules[${i}] (${entry.name})`
        onlyKeys(entry, ['name', 'from', 'to', 'subject', 'tag'], where)
        if (entry.tag === undefined) fail(`${where}: tag is required`)
        const tag = tags.find((tag) => tag.name === entry.tag)
        if (tag === undefined) fail(`${where}: no tag ${JSON.stringify(entry.tag)}`)
        // A rule reads the headers and extracts nothing, so its tag's webhooks must do without params
        for (const action of tag.actions) {
            for (const placeholder of actions.get(action.name)!.placeholders.keys()) {
                if (!(BUILT_INS as readonly string[]).includes(placeholder)) {
                    fail(`${where}: tag "${tag.name}" runs action "${action.name}", whose {${placeholder}} only the model can fill`)
                }
            }
        }

        if (entry.from === undefined && entry.to === undefined && entry.subject === undefined) fail(`${where}: from, to or subject is required`)
        const rule: Rule = { name: entry.name, tag }
        for (const key of ['from', 'to'] as const) {
            const pattern = entry[key]
            if (pattern === undefined) continue
            if (typeof pattern !== 'string' || !ADDRESS_PATTERN.test(pattern)) fail(`${where}: ${key} must be an address pattern such as "*@example.com"`)
            rule[key] = pattern.toLowerCase()
        }
        if (entry.subject !== undefined) {
            if (typeof entry.subject !== 'string' || entry.subject.replaceAll('*', '').trim() === '') {
                fail(`${where}: subject must be a pattern with text in it, such as "*invoice*"`)
            }
            if (/[\r\n]/.test(entry.subject)) fail(`${where}: subject must be one line`)
            rule.subject = entry.subject.toLowerCase()
        }
        rules.push(rule)
    })
    return rules
}

function readErrorActions(value: unknown, actions: Map<string, { action: Action; placeholders: Placeholders }>): WebhookAction[] {
    if (value === undefined) return []
    if (!Array.isArray(value)) fail('error_actions must be a list of action names')

    const resolved: WebhookAction[] = []
    for (const name of value) {
        const found = typeof name === 'string' ? actions.get(name) : undefined
        if (found === undefined) fail(`error_actions: no action ${JSON.stringify(name)}`)
        const action = found.action
        if (action.type !== 'webhook') fail(`error_actions: action "${name}" is a forward; only webhooks can run when mail was not delivered`)
        if (resolved.includes(action)) fail(`error_actions: action "${name}" is listed twice`)
        for (const [placeholder, used] of found.placeholders) {
            if (!ERROR_PLACEHOLDERS.includes(placeholder)) fail(`${used}: {${placeholder}} is not available to error_actions`)
        }
        resolved.push(action)
    }
    return resolved
}

function readLlm(value: unknown): LlmConfig {
    if (value === undefined) fail('llm is required')
    if (!isTable(value)) fail('llm must be a table')
    onlyKeys(value, ['provider', 'model', 'effort', 'prompt', 'max_body_chars'], 'llm')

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
    if (value.prompt !== undefined) {
        if (typeof value.prompt !== 'string') fail('llm.prompt must be a string')
        if (value.prompt.trim() !== '') llm.prompt = value.prompt.trim()
    }
    if (value.max_body_chars !== undefined) {
        if (typeof value.max_body_chars !== 'number' || !Number.isInteger(value.max_body_chars) || value.max_body_chars < 1) {
            fail('llm.max_body_chars must be a positive integer')
        }
        llm.maxBodyChars = value.max_body_chars
    }
    return llm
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
            if (typeof entry.to !== 'string' || !FORWARD_ADDRESS.test(entry.to)) fail(`${where}.to must be an email address`)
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
    // A reference at the start can supply the entire URL. Elsewhere "1" stands in for it, which
    // suits a port and a path. In a host it can break the url ("hooks.1" reads as a bad IPv4
    // address), so a url with a reference that does not parse is held only to its written scheme.
    // The expanded value is checked in full before sending.
    if (entry.url.search(ENV_REF) !== 0) {
        const url = entry.url.replaceAll(ENV_REF, '1')
        if (URL.canParse(url)) {
            if (!isHttps(url)) fail(`${where}.url must be an https URL`)
            if (hasCredentials(url)) fail(`${where}.url must not include a username or password; send them in headers`)
        } else if (url === entry.url || !/^https:\/\//i.test(entry.url)) {
            fail(`${where}.url must be an https URL`)
        }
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
        if (typeof spec !== 'string' || spec.trim() === '') fail(`${where}: param "${name}" must be a string describing what to extract`)
        params[name] = spec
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
    if (!Array.isArray(value)) fail(`${where}: actions is required`)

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
    return resolved
}

function noPlaceholders(text: string, where: string): void {
    const match = text.replaceAll(ENV_REF, '').match(PLACEHOLDER)
    if (match !== null) fail(`${where}: placeholders such as ${match[0]} are only allowed in body`)
}

function wholeRefs(text: string, where: string): void {
    if (BROKEN_REF.test(text)) fail(`${where}: "\${" must begin a reference such as \${NAME}, named with letters, digits and _`)
}

// For a url that parses. fetch sends nothing for a username or password in it, so a webhook
// would post without its credentials.
export function hasCredentials(url: string): boolean {
    const { username, password } = new URL(url)
    return username !== '' || password !== ''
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
