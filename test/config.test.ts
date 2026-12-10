import { describe, expect, it } from 'vitest'
import { ConfigError, parseConfig } from '../src/config'

const VALID = `
mode = "route"
default = "important"

[llm]
provider = "anthropic"
model = "claude-opus-5-5"
effort = "low"
prompt = "I read the Rust newsletter."

[actions.main]
type = "forward"
to = "me@example.com"

[actions.ads]
type = "forward"
to = "ads@example.com"

[actions.sms]
type = "webhook"
url = "https://notify.example.com/webhook?channels=voice"
headers = { Authorization = "Bearer \${NOTIFY_TOKEN}" }
body = { title = "{code} {sender_domain}", level = "high", tags = ["otp", 1, true], extra = { to = "{to}" } }

[[tags]]
tag = "otp"
description = "One-time codes"
params = { code = "the verification code" }
actions = ["main", "sms"]

[[tags]]
tag = "ad"
description = "Marketing"
actions = ["ads"]

[[tags]]
tag = "important"
description = "Everything else"
actions = ["main"]
`

// Replaces the first occurrence of a line, so each case states only what it breaks
function edit(from: string, to: string, source = VALID): string {
    if (!source.includes(from)) throw new Error(`test setup: ${from} not in config`)
    return source.replace(from, to)
}

function failure(source: string): string {
    try {
        parseConfig(source)
    } catch (error) {
        expect(error).toBeInstanceOf(ConfigError)
        return (error as Error).message
    }
    throw new Error('config was accepted')
}

describe('parseConfig', () => {
    it('reads a valid config, resolving each tag to its actions', () => {
        const config = parseConfig(VALID)

        expect(config.mode).toBe('route')
        expect(config.llm).toEqual({
            provider: 'anthropic',
            model: 'claude-opus-5-5',
            effort: 'low',
            prompt: 'I read the Rust newsletter.',
            maxBodyChars: 20_000,
        })
        expect(config.tags.map((tag) => tag.name)).toEqual(['otp', 'ad', 'important'])
        expect(config.default.name).toBe('important')

        const otp = config.tags[0]!
        expect(otp.description).toBe('One-time codes')
        expect(otp.params).toEqual({ code: 'the verification code' })
        expect(otp.actions).toEqual([
            { name: 'main', type: 'forward', to: 'me@example.com' },
            {
                name: 'sms',
                type: 'webhook',
                url: 'https://notify.example.com/webhook?channels=voice',
                headers: { Authorization: 'Bearer ${NOTIFY_TOKEN}' },
                body: { title: '{code} {sender_domain}', level: 'high', tags: ['otp', 1, true], extra: { to: '{to}' } },
            },
        ])
        expect(config.tags[1]!.params).toEqual({})
    })

    it('leaves out the optional llm settings, with the body limit defaulted', () => {
        const config = parseConfig(edit('effort = "low"\nprompt = "I read the Rust newsletter."\n', ''))
        expect(config.llm).toEqual({ provider: 'anthropic', model: 'claude-opus-5-5', maxBodyChars: 20_000 })
    })

    it('takes a body limit', () => {
        expect(parseConfig(edit('effort = "low"', 'effort = "low"\nmax_body_chars = 5000')).llm.maxBodyChars).toBe(5000)
    })

    it('reports TOML syntax errors as config errors', () => {
        expect(failure('mode = ')).toMatch(/^invalid TOML/)
    })

    describe('rejects unknown keys', () => {
        it.each([
            ['at the top level', edit('mode = "route"', 'mode = "route"\nmodes = "tag"'), /^unknown key "modes"$/],
            ['in llm', edit('effort = "low"', 'effort = "low"\ntemperature = 0'), /^llm: unknown key "temperature"$/],
            ['in an action', edit('to = "ads@example.com"', 'to = "ads@example.com"\ncc = "x@example.com"'), /^actions\.ads: unknown key "cc"$/],
            ['in a tag', edit('description = "Marketing"', 'description = "Marketing"\npriority = 1'), /^tags\[1\] \(ad\): unknown key "priority"$/],
        ])('%s', (_, source, message) => {
            expect(failure(source)).toMatch(message)
        })
    })

    describe('mode and default', () => {
        it('requires a known mode', () => {
            expect(failure(edit('mode = "route"\n', ''))).toBe('mode is required: "tag" or "route"')
            expect(failure(edit('mode = "route"', 'mode = "sort"'))).toBe('mode must be "tag" or "route"')
        })

        it('requires the default to name a tag', () => {
            expect(failure(edit('default = "important"\n', ''))).toBe('default is required')
            expect(failure(edit('default = "important"', 'default = "other"'))).toBe('default: no tag "other"')
        })
    })

    describe('llm', () => {
        it('requires the section', () => {
            const source = edit('[llm]\nprovider = "anthropic"\nmodel = "claude-opus-5-5"\neffort = "low"\nprompt = "I read the Rust newsletter."\n', '')
            expect(failure(source)).toBe('llm is required')
        })

        it('requires a known provider and a model', () => {
            expect(failure(edit('provider = "anthropic"', 'provider = "mistral"'))).toBe('llm.provider must be "anthropic" or "openai"')
            expect(failure(edit('model = "claude-opus-5-5"\n', ''))).toBe('llm.model is required')
            expect(failure(edit('model = "claude-opus-5-5"', 'model = ""'))).toBe('llm.model is required')
        })

        it('checks the effort against what the provider takes', () => {
            expect(failure(edit('effort = "low"', 'effort = "minimal"'))).toBe(
                'llm.effort must be one of low, medium, high, xhigh, max for anthropic',
            )
            const openai = edit('effort = "low"', 'effort = "minimal"', edit('provider = "anthropic"', 'provider = "openai"'))
            expect(parseConfig(openai).llm.effort).toBe('minimal')
        })

        it('takes the prompt as a string, under that name only', () => {
            expect(parseConfig(VALID).llm.prompt).toBe('I read the Rust newsletter.')
            expect(failure(edit('prompt = "I read the Rust newsletter."', 'prompt = ["a"]'))).toBe('llm.prompt must be a string')
            expect(failure(edit('prompt = "I read the Rust newsletter."', 'context = "x"'))).toBe('llm: unknown key "context"')
        })

        it('takes only a positive whole body limit', () => {
            expect(failure(edit('effort = "low"', 'effort = "low"\nmax_body_chars = 0'))).toBe('llm.max_body_chars must be a positive integer')
            expect(failure(edit('effort = "low"', 'effort = "low"\nmax_body_chars = 1.5'))).toBe('llm.max_body_chars must be a positive integer')
        })
    })

    describe('tags', () => {
        it('limits distinct nullable params across tags only for Anthropic', () => {
            const extra = Array.from({ length: 15 }, (_, i) => `p${i} = "value"`).join(', ')
            const permitted = edit('tag = "ad"', `tag = "ad"\nparams = { code = "shared", ${extra} }`)
            expect(() => parseConfig(permitted)).not.toThrow()
            const tooMany = edit('tag = "important"', 'tag = "important"\nparams = { extra = "value" }', permitted)
            expect(failure(tooMany)).toMatch(/anthropic.*16/i)
            expect(() => parseConfig(edit('provider = "anthropic"', 'provider = "openai"', tooMany))).not.toThrow()
        })

        it('rejects tag-specific placeholders in default webhooks handling other tags', () => {
            const route = edit('default = "important"', 'default = "otp"')
            expect(() => parseConfig(route)).not.toThrow()
            const tag = edit('mode = "route"', 'mode = "tag"', route)
            expect(failure(tag)).toMatch(/code.*tag mode/)
            expect(() => parseConfig(edit('{code}', '{tag}', tag))).not.toThrow()
        })

        it('rejects unsupported options on extraction fields', () => {
            expect(failure(edit('code = "the verification code"', 'code = { description = "code", verbatim = true }'))).toMatch(/unknown key/)
        })
        it('requires at least one', () => {
            const source = 'mode = "tag"\ndefault = "x"\n[llm]\nprovider = "openai"\nmodel = "m"\n'
            expect(failure(source)).toBe('tags is required: at least one [[tags]] entry')
        })

        it('requires names that fit in a header, without repeats', () => {
            expect(failure(edit('tag = "ad"', 'tag = "Ad Mail"'))).toMatch(/^tags\[1\]: tag must match/)
            expect(failure(edit('tag = "ad"', 'tag = "otp"'))).toBe('tags[1]: tag "otp" is used twice')
        })

        it('requires a description, since it is all the model knows of the tag', () => {
            expect(failure(edit('description = "Marketing"\n', ''))).toBe('tags[1] (ad): description is required')
        })

        it('requires actions that exist, each once', () => {
            expect(failure(edit('actions = ["ads"]', 'actions = []'))).toBe('tags[1] (ad): actions is required')
            expect(failure(edit('actions = ["ads"]', 'actions = ["adz"]'))).toBe('tags[1] (ad): no action "adz"')
            expect(failure(edit('actions = ["ads"]', 'actions = ["ads", "ads"]'))).toBe('tags[1] (ad): action "ads" is listed twice')
        })

        it('requires every tag to forward somewhere, so no tag can lose mail', () => {
            expect(failure(edit('actions = ["main", "sms"]', 'actions = ["sms"]'))).toBe(
                'tags[0] (otp): needs at least one forward action, or its mail would be lost',
            )
        })

        it('requires param names usable as placeholders, apart from the built-in ones', () => {
            expect(failure(edit('params = { code = "the verification code" }', 'params = { Code = "x" }'))).toMatch(
                /^tags\[0\] \(otp\): param "Code" must match/,
            )
            expect(failure(edit('params = { code = "the verification code" }', 'params = { code = "x", subject = "y" }'))).toBe(
                'tags[0] (otp): param "subject" is built in',
            )
            expect(failure(edit('params = { code = "the verification code" }', 'params = { code = 6 }'))).toBe(
                'tags[0] (otp): param "code" needs a description',
            )
        })
    })

    describe('actions', () => {
        it('requires a known type', () => {
            expect(failure(edit('type = "forward"\nto = "ads@example.com"', 'type = "drop"'))).toBe('actions.ads.type must be "forward" or "webhook"')
        })

        it('requires a forward to name one address', () => {
            expect(failure(edit('to = "ads@example.com"', 'to = "ads"'))).toBe('actions.ads.to must be an email address')
            expect(failure(edit('to = "ads@example.com"', 'to = ["a@example.com"]'))).toBe('actions.ads.to must be an email address')
        })

        it('identifies a trailing comma on the default forward at startup', () => {
            const source = edit('to = "me@example.com"', 'to = "me@example.com,"')
            expect(failure(source)).toBe('actions.main.to must be an email address without a trailing comma')
        })

        it.each([
            'Alice <me@example.com>', 'a@example.com,b@example.com', 'a,b@example.com', 'a@b@example.com',
            'a..b@example.com', '.a@example.com', 'a.@example.com', 'me@example..com',
            'me@-example.com', 'me@example-.com', 'me@exam_ple.com', 'me@example.com.',
            'me@' + 'a'.repeat(64) + '.com', 'a'.repeat(65) + '@example.com',
        ])('rejects malformed forward destination %s', to => {
            const source = edit('to = "ads@example.com"', 'to = ' + JSON.stringify(to))
            expect(failure(source)).toBe('actions.ads.to must be an email address')
        })

        it.each(['Alice+alerts@Mail.Example.com', "O'Neil.Billing@sub-domain.example", '"Last,First"@example.com',
            '用户@例子.公司'])('preserves the bare forward address %s', to => {
            const source = edit('to = "ads@example.com"', 'to = ' + JSON.stringify(to))
            expect(parseConfig(source).tags[1]!.actions[0]).toMatchObject({ type: 'forward', to })
        })

        it('requires a webhook to post over https', () => {
            const source = edit('url = "https://notify.example.com/webhook?channels=voice"', 'url = "http://notify.example.com/webhook"')
            expect(failure(source)).toBe('actions.sms.url must be an https URL')
        })

        it('lets the url come from the environment, checked when it is used', () => {
            const source = edit('url = "https://notify.example.com/webhook?channels=voice"', 'url = "${NOTIFY_URL}"')
            expect(parseConfig(source).tags[0]!.actions[1]).toMatchObject({ url: '${NOTIFY_URL}' })
        })

        it('checks a written scheme even when the rest of the url comes from the environment', () => {
            const http = edit('url = "https://notify.example.com/webhook?channels=voice"', 'url = "http://notify.example.com/${TOKEN}"')
            expect(failure(http)).toBe('actions.sms.url must be an https URL')
            const https = edit('url = "https://notify.example.com/webhook?channels=voice"', 'url = "https://notify.example.com/${TOKEN}"')
            expect(() => parseConfig(https)).not.toThrow()
            const broken = edit('url = "https://notify.example.com/webhook?channels=voice"', 'url = "https://notify example.com/${TOKEN}"')
            expect(failure(broken)).toBe('actions.sms.url must be an https URL')
        })

        it('admits an environment reference in the port', () => {
            const source = edit('notify.example.com/webhook', 'notify.example.com:${PORT}/webhook')
            expect(() => parseConfig(source)).not.toThrow()
        })

        it('requires header names and values that HTTP can carry', () => {
            const header = 'headers = { Authorization = "Bearer ${NOTIFY_TOKEN}" }'
            expect(failure(edit(header, 'headers = { "X Token" = "x" }'))).toBe('actions.sms.headers: "X Token" is not a valid header name')
            expect(failure(edit(header, 'headers = { "X-Note" = "line one\\nline two" }'))).toBe('actions.sms.headers.X-Note must be one line')
        })

        // fetch would join the two values into one, which no receiver accepts as a token
        it('rejects a header named twice in different case', () => {
            const source = edit('headers = { Authorization = "Bearer ${NOTIFY_TOKEN}" }', 'headers = { Authorization = "a", authorization = "b" }')
            expect(failure(source)).toBe('actions.sms.headers: "authorization" is set twice, since header names ignore case')
        })

        it('rejects an action that nothing uses, which is usually one left out of a tag', () => {
            expect(failure(edit('actions = ["main", "sms"]', 'actions = ["main"]'))).toBe('actions.sms is not used by any tag')
            const hook = edit('actions = ["main", "sms"]', 'actions = ["main"]')
                .replace('{code} {sender_domain}', '{sender_domain}')
                .replace('mode = "route"', 'mode = "route"\nunforwardable_webhook = "sms"')
            expect(() => parseConfig(hook)).not.toThrow()
        })

        it.each(['通知', '通知 ${NOTIFY_TOKEN}', '${NOTIFY_TOKEN} 通知'])('rejects unencodable literal header text in %s', value => {
            const source = edit('Authorization = "Bearer ${NOTIFY_TOKEN}"', `"X-Note" = "${value}"`)
            expect(failure(source)).toBe('actions.sms.headers.X-Note is not a valid HTTP header value')
        })

        it('preserves valid header templates for runtime expansion', () => {
            const source = edit('Authorization = "Bearer ${NOTIFY_TOKEN}"', '"X-Note" = "Café ${NOTIFY_TOKEN}"')
            expect(parseConfig(source).tags[0]!.actions[1]).toMatchObject({ headers: { 'X-Note': 'Café ${NOTIFY_TOKEN}' } })
        })

        it('keeps mail content out of the url and headers', () => {
            const url = edit('url = "https://notify.example.com/webhook?channels=voice"', 'url = "https://notify.example.com/{subject}"')
            expect(failure(url)).toBe('actions.sms.url: placeholders such as {subject} are only allowed in body')
            const header = edit('headers = { Authorization = "Bearer ${NOTIFY_TOKEN}" }', 'headers = { "X-Code" = "{code}" }')
            expect(failure(header)).toBe('actions.sms.headers.X-Code: placeholders such as {code} are only allowed in body')
        })

        it('keeps secrets out of the body', () => {
            const source = edit('level = "high"', 'level = "${NOTIFY_TOKEN}"')
            expect(failure(source)).toBe('actions.sms.body.level: ${...} is only allowed in url and headers')
        })

        // A mistyped name would be sent as written: the receiver gets the literal text on every mail
        it.each(['${NOTIFY-TOKEN}', '${NOTIFY_TOKEN', '${ NOTIFY_TOKEN }', '${}'])('rejects the malformed reference %s', reference => {
            const header = edit('Authorization = "Bearer ${NOTIFY_TOKEN}"', `Authorization = "Bearer ${reference}"`)
            expect(failure(header)).toBe('actions.sms.headers.Authorization: "${" must begin a reference such as ${NAME}, named with letters, digits and _')
            const url = edit('webhook?channels=voice', `webhook?token=${reference}`)
            expect(failure(url)).toBe('actions.sms.url: "${" must begin a reference such as ${NAME}, named with letters, digits and _')
        })

        it.each(['{Code}', '{sender-domain}', '{ code }'])('rejects the malformed placeholder %s', placeholder => {
            const source = edit('title = "{code} {sender_domain}"', `title = "${placeholder}"`)
            expect(failure(source)).toBe(`actions.sms.body.title: ${placeholder} is not a placeholder; names use lowercase letters, digits and _`)
        })

        it('leaves braces that do not look like a placeholder alone', () => {
            const source = edit('level = "high"', 'level = "{} { a b } {1} $5"')
            expect(() => parseConfig(source)).not.toThrow()
        })

        it('requires headers to be strings and a body table', () => {
            expect(failure(edit('Authorization = "Bearer ${NOTIFY_TOKEN}"', 'Retry = 3'))).toBe('actions.sms.headers.Retry must be a string')
            const body = VALID.split('\n').find((line) => line.startsWith('body = '))!
            expect(failure(edit(body, 'body = "x"'))).toBe('actions.sms.body must be a table')
            expect(failure(edit(`${body}\n`, ''))).toBe('actions.sms.body is required')
        })

        it('requires placeholders that every tag using the action can fill', () => {
            expect(failure(edit('{code} {sender_domain}', '{code} {sender}'))).toBe(
                'actions.sms.body.title: {sender} is not a built-in placeholder or a param of tag "otp"',
            )
            const shared = edit('actions = ["ads"]', 'actions = ["ads", "sms"]')
            expect(failure(shared)).toBe('actions.sms.body.title: {code} is not a built-in placeholder or a param of tag "ad"')
        })

        it('does not count names every object inherits as params', () => {
            expect(failure(edit('{code} {sender_domain}', '{code} {constructor}'))).toBe(
                'actions.sms.body.title: {constructor} is not a built-in placeholder or a param of tag "otp"',
            )
        })

        it('keeps every key of a body or header table, even one named __proto__', () => {
            const source = edit('level = "high"', 'level = "high", "__proto__" = "x"', edit('headers = { Authorization', 'headers = { "__proto__" = "y", Authorization'))
            const sms = parseConfig(source).tags[0]!.actions[1]!
            expect(sms.type === 'webhook' && Object.hasOwn(sms.body, '__proto__')).toBe(true)
            expect(sms.type === 'webhook' && sms.body['__proto__']).toBe('x')
            expect(sms.type === 'webhook' && Object.keys(sms.headers)).toEqual(['__proto__', 'Authorization'])
        })

        it('rejects values JSON cannot carry', () => {
            expect(failure(edit('level = "high"', 'level = 2026-12-02'))).toBe('actions.sms.body.level must be a string, number, boolean, array or table')
        })
    })
})
