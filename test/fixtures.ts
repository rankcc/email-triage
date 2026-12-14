import { type Config, parseConfig } from '../src/config'
import type { Mail } from '../src/mail'

export const TOML = `
default_tag = "important"

[llm]
provider = "anthropic"
model = "claude-opus-5-5"
effort = "low"
prompt = "I read the Rust newsletter."
max_body_chars = 200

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
body = { title = "{code} {sender_domain}", level = "high" }

[[tags]]
tag = "otp"
description = "One-time codes and sign-in links"
params = { code = "the verification code" }
actions = ["main", "sms"]

[[tags]]
tag = "ad"
description = "Marketing and promotions"
actions = ["ads"]

[[tags]]
tag = "important"
description = "Everything else"
actions = ["main"]
`

// The same config with the person's aliases on one domain, as for mail forwarded on from another mailbox
export const ALIASED = TOML.replace('default_tag = "important"', 'alias_domains = ["alias.example"]\ndefault_tag = "important"')

export function config(source = TOML): Config {
    return parseConfig(source)
}

export const MAIL: Mail = {
    envelopeFrom: 'bounces+123@em.github.com',
    to: 'me@example.net',
    toSource: 'envelope',
    from: 'noreply@github.com',
    fromName: 'GitHub',
    subject: 'Your sign-in code',
    date: '2026-12-02T10:00:00.000Z',
    bulkHeaders: [],
    text: 'Your code is 482913. It expires in 10 minutes.',
    html: '',
    attachments: [],
}
