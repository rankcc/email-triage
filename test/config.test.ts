import { describe, expect, it } from 'vitest'
import { ConfigError, parseConfig } from '../src/config'

const VALID = `
default_tag = "important"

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

        expect(config.llm).toEqual({
            provider: 'anthropic',
            model: 'claude-opus-5-5',
            effort: 'low',
            prompt: 'I read the Rust newsletter.',
            maxBodyChars: 20_000,
        })
        expect(config.tags.map((tag) => tag.name)).toEqual(['otp', 'ad', 'important'])
        expect(config.defaultTag.name).toBe('important')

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
        expect(failure('default_tag = ')).toMatch(/^invalid TOML/)
    })

    describe('rejects unknown keys', () => {
        it.each([
            ['at the top level', edit('default_tag = "important"', 'default_tag = "important"\nfallback = "ad"'), /^unknown key "fallback"$/],
            ['in llm', edit('effort = "low"', 'effort = "low"\ntemperature = 0'), /^llm: unknown key "temperature"$/],
            ['in an action', edit('to = "ads@example.com"', 'to = "ads@example.com"\ncc = "x@example.com"'), /^actions\.ads: unknown key "cc"$/],
            ['in a tag', edit('description = "Marketing"', 'description = "Marketing"\npriority = 1'), /^tags\[1\] \(ad\): unknown key "priority"$/],
        ])('%s', (_, source, message) => {
            expect(failure(source)).toMatch(message)
        })
    })

    describe('default', () => {
        // A trial run is every tag listing the inbox; a switch for it would be a second way to say that
        it('has no webhook of its own for mail that cannot be forwarded', () => {
            expect(failure(edit('default_tag = "important"', 'default_tag = "important"\nunforwardable_webhook = "sms"'))).toBe('unknown key "unforwardable_webhook"')
        })

        it('has no mode setting', () => {
            expect(failure(edit('default_tag = "important"', 'mode = "tag"\ndefault_tag = "important"'))).toBe('unknown key "mode"')
        })

        it('goes by default_tag, the name that says what it holds', () => {
            expect(failure(edit('default_tag = "important"', 'default = "important"'))).toBe('unknown key "default"')
        })

        it('requires the default to name a tag', () => {
            expect(failure(edit('default_tag = "important"\n', ''))).toBe('default_tag is required')
            expect(failure(edit('default_tag = "important"', 'default_tag = "other"'))).toBe('default_tag: no tag "other"')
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
            const tooMany = edit('[[tags]]\ntag = "important"', '[[tags]]\ntag = "important"\nparams = { extra = "value" }', permitted)
            expect(failure(tooMany)).toMatch(/anthropic.*16/i)
            expect(() => parseConfig(edit('provider = "anthropic"', 'provider = "openai"', tooMany))).not.toThrow()
        })

        it('lets the default tag use its own params in a webhook', () => {
            expect(() => parseConfig(edit('default_tag = "important"', 'default_tag = "otp"'))).not.toThrow()
        })

        // One way to write a param: its name and what to extract
        it.each(['{ description = "code" }', '6', '""', '"  "'])('takes a param as a description string, not %s', (value) => {
            expect(failure(edit('code = "the verification code"', `code = ${value}`))).toBe(
                'tags[0] (otp): param "code" must be a string describing what to extract',
            )
        })
        it('requires at least one', () => {
            const source = 'default_tag = "x"\n[llm]\nprovider = "openai"\nmodel = "m"\n'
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
            expect(failure(edit('actions = ["ads"]\n', ''))).toBe('tags[1] (ad): actions is required')
            expect(failure(edit('actions = ["ads"]', 'actions = ["adz"]'))).toBe('tags[1] (ad): no action "adz"')
            expect(failure(edit('actions = ["ads"]', 'actions = ["ads", "ads"]'))).toBe('tags[1] (ad): action "ads" is listed twice')
        })

        it('lets a tag run no forward, or no action at all', () => {
            const { tags } = parseConfig(edit('actions = ["main", "sms"]', 'actions = ["sms"]', edit('actions = ["ads"]', 'actions = []')))
            expect(tags.map((tag) => tag.actions.map((action) => action.name))).toEqual([['sms'], [], ['main']])
        })

        it('requires param names usable as placeholders, apart from the built-in ones', () => {
            expect(failure(edit('params = { code = "the verification code" }', 'params = { Code = "x" }'))).toMatch(
                /^tags\[0\] \(otp\): param "Code" must match/,
            )
            expect(failure(edit('params = { code = "the verification code" }', 'params = { code = "x", subject = "y" }'))).toBe(
                'tags[0] (otp): param "subject" is built in',
            )
        })

        // Assigned to a plain object it would set the prototype and vanish; the name rule stops it first
        it('rejects a param named __proto__', () => {
            expect(failure(edit('params = { code = "the verification code" }', 'params = { code = "x", "__proto__" = "y" }'))).toMatch(
                /^tags\[0\] \(otp\): param "__proto__" must match/,
            )
        })
    })

    describe('error_actions', () => {
        const alert = '\n[actions.alert]\ntype = "webhook"\nurl = "https://hooks.example.com/alert"\nbody = { title = "{error} {sender_domain}", text = "{from} {subject} {to} {detail}" }\n'
        const withAlert = (list = '["alert"]', actions = alert) => edit('default_tag = "important"', `default_tag = "important"\nerror_actions = ${list}`) + actions

        it('are optional, and resolve to the webhooks they name', () => {
            expect(parseConfig(VALID).errorActions).toEqual([])
            expect(parseConfig(withAlert('[]', '')).errorActions).toEqual([])
            expect(parseConfig(withAlert()).errorActions).toMatchObject([{ name: 'alert', type: 'webhook', url: 'https://hooks.example.com/alert' }])
        })

        it('must be a list of known actions, each named once', () => {
            expect(failure(withAlert('"alert"'))).toBe('error_actions must be a list of action names')
            expect(failure(withAlert('["alert", "nope"]'))).toBe('error_actions: no action "nope"')
            expect(failure(withAlert('["alert", "alert"]'))).toBe('error_actions: action "alert" is listed twice')
        })

        // They run when the mail could not be forwarded, so forwarding it elsewhere is not on offer
        it('take webhooks only', () => {
            expect(failure(withAlert('["alert", "main"]'))).toBe('error_actions: action "main" is a forward; only webhooks can run when mail was not delivered')
        })

        it.each(['tag', 'code'])('cannot use {%s}, which a mail that was never classified does not have', (name) => {
            expect(failure(withAlert('["alert"]', alert.replace('{error}', `{${name}}`)))).toBe(`actions.alert.body.title: {${name}} is not available to error_actions`)
        })

        it.each(['error', 'detail'])('keep {%s} to themselves', (name) => {
            const source = edit('{code} {sender_domain}', `{code} {${name}}`)
            expect(failure(source)).toBe(`actions.sms.body.title: {${name}} is not a built-in placeholder or a param of tag "otp"`)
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

        // Only a slip of the hand is caught here: whether an address works is for Email Routing to say
        it.each(['Alice <me@example.com>', 'a@example.com,b@example.com', 'me@example.com,', 'a@b@example.com', 'me@example', 'me @example.com'])(
            'rejects %s, which is not one bare address', to => {
                const source = edit('to = "ads@example.com"', 'to = ' + JSON.stringify(to))
                expect(failure(source)).toBe('actions.ads.to must be an email address')
            })

        it.each(['Alice+alerts@Mail.Example.com', "O'Neil.Billing@sub-domain.example", '用户@例子.公司'])('keeps the address %s as written', to => {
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
            const broken = edit('url = "https://notify.example.com/webhook?channels=voice"', 'url = "https://notify example.com/webhook"')
            expect(failure(broken)).toBe('actions.sms.url must be an https URL')
        })

        // Checked with a stand-in, "hooks.${DOMAIN}" would read as a bad IPv4 address
        it.each(['https://hooks.${DOMAIN}/alert', 'https://[${ADDRESS}]/alert', 'HTTPS://hooks.${DOMAIN}:${PORT}/alert'])(
            'admits an environment reference in the host: %s',
            (url) => {
                const source = edit('url = "https://notify.example.com/webhook?channels=voice"', `url = "${url}"`)
                expect(parseConfig(source).tags[0]!.actions[1]).toMatchObject({ url })
            },
        )

        it('still checks the written scheme of such a url', () => {
            const source = edit('url = "https://notify.example.com/webhook?channels=voice"', 'url = "http://hooks.${DOMAIN}/alert"')
            expect(failure(source)).toBe('actions.sms.url must be an https URL')
        })

        // fetch sends nothing for them, so the webhook would post without its credentials
        it.each([
            'https://user:pass@notify.example.com/webhook',
            'https://token@notify.example.com/webhook',
            'https://${NOTIFY_USER}:${NOTIFY_TOKEN}@notify.example.com/webhook',
        ])('rejects a username or password in the url: %s', (url) => {
            const source = edit('url = "https://notify.example.com/webhook?channels=voice"', `url = "${url}"`)
            expect(failure(source)).toBe('actions.sms.url must not include a username or password; send them in headers')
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

        // A trial run lists only the inbox in every tag, with the other actions already written
        it('allows an action that nothing uses yet', () => {
            const config = parseConfig(edit('actions = ["main", "sms"]', 'actions = ["main"]'))
            expect(config.tags[0]!.actions.map((action) => action.name)).toEqual(['main'])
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

    describe('rules', () => {
        const rule = (body: string) => `${VALID}\n[[rules]]\n${body}\n`
        const GITHUB = 'name = "github"\nfrom = "notifications@github.com"\ntag = "ad"'

        it('has none unless the config lists some', () => {
            expect(parseConfig(VALID).rules).toEqual([])
        })

        it('reads them in order, each resolved to its tag, with patterns in lower case', () => {
            const { rules, tags } = parseConfig(`${rule(GITHUB)}\n[[rules]]\nname = "ci"\nfrom = "*@GitHub.com"\nsubject = "*Run FAILED*"\ntag = "important"\n`)
            expect(rules).toEqual([
                { name: 'github', from: 'notifications@github.com', tag: tags[1] },
                { name: 'ci', from: '*@github.com', subject: '*run failed*', tag: tags[2] },
            ])
        })

        it('takes a rule on the recipient alone', () => {
            expect(parseConfig(rule('name = "shop"\nto = "Shopping+*@Example.com"\ntag = "ad"')).rules[0]).toEqual({ name: 'shop', to: 'shopping+*@example.com', tag: expect.objectContaining({ name: 'ad' }) })
        })

        it('takes a rule on the subject alone', () => {
            expect(parseConfig(rule('name = "digest"\nsubject = "Weekly digest*"\ntag = "ad"')).rules[0]).toMatchObject({ name: 'digest', subject: 'weekly digest*' })
        })

        it.each([
            ['a table in place of the list', `${VALID}\n[rules]\nname = "github"\n`, 'rules must be an array of [[rules]] entries'],
            ['no name', rule('from = "a@example.com"\ntag = "ad"'), 'rules[0]: name is required'],
            ['a name that is not plain', rule('name = "Git Hub"\nfrom = "a@example.com"\ntag = "ad"'), 'rules[0]: name must match /^[a-z][a-z0-9_-]{0,31}$/'],
            ['a name used twice', `${rule(GITHUB)}\n[[rules]]\n${GITHUB}\n`, 'rules[1]: name "github" is used twice'],
            ['an unknown key', rule(`${GITHUB}\ncc = "me@example.com"`), 'rules[0] (github): unknown key "cc"'],
            ['no tag', rule('name = "github"\nfrom = "a@example.com"'), 'rules[0] (github): tag is required'],
            ['a tag that does not exist', rule('name = "github"\nfrom = "a@example.com"\ntag = "spam"'), 'rules[0] (github): no tag "spam"'],
            ['no condition', rule('name = "github"\ntag = "ad"'), 'rules[0] (github): from, to or subject is required'],
            ['a sender that is not text', rule('name = "github"\nfrom = 1\ntag = "ad"'), 'rules[0] (github): from must be an address pattern such as "*@example.com"'],
            ['a sender without @', rule('name = "github"\nfrom = "github.com"\ntag = "ad"'), 'rules[0] (github): from must be an address pattern such as "*@example.com"'],
            ['a sender with a display name', rule('name = "github"\nfrom = "GitHub <notifications@github.com>"\ntag = "ad"'), 'rules[0] (github): from must be an address pattern such as "*@example.com"'],
            ['a recipient that is not text', rule('name = "github"\nto = true\ntag = "ad"'), 'rules[0] (github): to must be an address pattern such as "*@example.com"'],
            ['a recipient without @', rule('name = "github"\nto = "example.com"\ntag = "ad"'), 'rules[0] (github): to must be an address pattern such as "*@example.com"'],
            ['an empty subject', rule('name = "github"\nsubject = ""\ntag = "ad"'), 'rules[0] (github): subject must be a pattern with text in it, such as "*invoice*"'],
            ['a subject that is all wildcard', rule('name = "github"\nsubject = "**"\ntag = "ad"'), 'rules[0] (github): subject must be a pattern with text in it, such as "*invoice*"'],
            ['a subject of two lines', rule('name = "github"\nsubject = "a\\nb"\ntag = "ad"'), 'rules[0] (github): subject must be one line'],
        ])('rejects %s', (_, source, message) => {
            expect(failure(source)).toBe(message)
        })

        // A rule reads the headers only, so it has nothing to fill a param with
        it('rejects a tag whose webhook needs a param only the model can fill', () => {
            expect(failure(rule('name = "codes"\nsubject = "*code*"\ntag = "otp"'))).toBe(
                'rules[0] (codes): tag "otp" runs action "sms", whose {code} only the model can fill',
            )
        })

        it('takes a tag whose webhook uses only what the headers give', () => {
            const source = edit('{code} {sender_domain}', '{tag} {from} {subject}', edit('params = { code = "the verification code" }\n', ''))
            expect(parseConfig(`${source}\n[[rules]]\nname = "codes"\nsubject = "*code*"\ntag = "otp"\n`).rules[0]!.tag.name).toBe('otp')
        })
    })
})
