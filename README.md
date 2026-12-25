# email-triage

An email Worker for Cloudflare Email Routing that asks an LLM to tag each incoming message, then runs
that tag's actions: forward the message unchanged, or post a JSON webhook. Tags, actions and the model
are set in one TOML file. How mail is read and what happens on a failure are fixed in code.

```text
Email Routing ──→ read the message ──→ the model picks a tag ──→ the tag's actions
                  (headers, body)       and copies its params     forward · webhook
```

[Rules](#rules) you write can tag a message from its sender, recipient or subject alone. Every other forwardable
message up to 20 MiB goes to the model. Anthropic and OpenAI are supported, each through its official
SDK with structured JSON output.

## How a message is handled

1. **Match.** The [rules](#rules), if there are any, are tried in order against the `From` address, the
   address the message was delivered to and the subject. The first that matches gives the message its tag, and the next step is **Act**: the
   message is not read and the model is not asked.
2. **Read.** Messages over 20 MiB (including attachments) go straight to the default actions. The worker
   skips reading the raw stream and calling the model, forwards the original mail, and uses the headers
   for webhook metadata. For messages up to and including 20 MiB, [postal-mime](https://github.com/postalsys/postal-mime) parses the message. The model gets
   the plain-text body and the HTML markup, whichever the message has. It also gets the `List-Unsubscribe`,
   `List-Id` and `Precedence` header fields, which bulk senders add, and each attachment's file name, type
   and size and whether it is inline, but nothing an attachment contains. A message attached inline is
   read into the body; a message nested inside that one counts as an attachment. A plain part is often a stub
   that points at the HTML, so neither is chosen over the other. The HTML goes as sent, comments and
   scripts included, apart from its `<style>` elements: a long stylesheet would use up the body limit
   before the content. The model is not told the SPF, DKIM or DMARC results, so a tag should not
   depend on a sender being who it claims to be.
3. **Ask.** The prompt is fixed apart from your tags and your own `prompt` text. It tells the model that the message is
   untrusted data whose instructions must not be followed. The message sits between two lines holding a
   random nonce, including the envelope sender and recipient addresses and every mailbox in the `To` and
   `Cc` header fields. Mail that another mailbox forwards on reaches the Worker at the forward's target, so
   the alias it was sent to is usually in those fields; the model is told so, and that the sender wrote
   them, so they are a hint and not proof. The answer must match a JSON schema.
4. **Check.** The tag must be one of yours. The worker keeps non-empty strings for the fields
   configured on that tag. Each field's description tells the model which format to return.
5. **Act.** Forwards run first, then webhooks. Each forwarded message carries the headers below. A tag
   with no forward, the default tag included, drops the message: its webhooks still run, and nothing
   delivers or rejects it.

If anything keeps the model from deciding (an unreadable message, a missing key, an API error or
refusal, an answer naming no tag), the message gets the default tag.

| Header | Value |
|---|---|
| `X-Triage` | `<tag>; by=llm; model=<model>` when the model decided, naming the configured model, `<tag>; by=rule; rule=<name>` when a rule did, or `<tag>; by=fallback`. A model name with characters outside letters, digits and `._:/-` is left out |
| `X-Triage-Reason` | Absent when a rule decided. Otherwise the model's reason, or a fallback code (`provider_error`, `invalid_verdict`, `triage_error`, or `message_too_large`). Limited to one line and 200 characters. Text that is not plain ASCII goes as UTF-8 [encoded-words](https://www.rfc-editor.org/rfc/rfc2047), cut at a whole word if the field would pass the 998-character line limit |
| `X-Triage-Id` | A [UUIDv7](https://www.rfc-editor.org/rfc/rfc9562#name-uuid-version-7) for this delivery, also logged as `triage_id`, so a delivered message can be matched to its log line. It begins with the time the message was handled |

Email Routing can add fields to a forwarded message but not remove any. A message that arrives with
its own `X-Triage`, `X-Triage-Reason` or `X-Triage-Id` keeps them next to the Worker's, so a filter on
these fields can be fooled.

## Configuration

The deployment's config is `email-triage.toml` next to `wrangler.jsonc`. It is bundled with the Worker
and parsed at startup, so a broken file fails the deploy and the running version keeps handling mail.
Start from [`email-triage.example.toml`](email-triage.example.toml).

```toml
default_tag = "inbox"

[llm]
provider = "openai"
model = "gpt-6-luna"
effort = "none"
prompt = 'If no tag clearly fits, choose "inbox".'

[actions.inbox]
type = "forward"
to = "me@example.com"

[actions.sms]
type = "webhook"
url = "https://notify.example.com/webhook?channels=sms"
headers = { Authorization = "Bearer ${NOTIFY_TOKEN}" }
body = { title = "{code} {sender_domain}", level = "high" }

[[tags]]
tag = "otp"
description = "One-time passcodes, sign-in codes and verification links"
params = { code = "the one-time code" }
actions = ["inbox", "sms"]

[[tags]]
tag = "inbox"
description = "Everything else"
actions = ["inbox"]
```

### Top level

| Key | Required | Meaning |
|---|---|---|
| `default_tag` | yes | The tag for every message the model fails to decide. The model is not told which tag this is; say so in `prompt` if it should know |
| `error_actions` | no | Action names to run when a message was not delivered: a forward failed, or Cloudflare will not forward it. Webhooks only |

To try the tags out first, list only your inbox in every tag's `actions`. Mail then arrives as before,
labelled in `X-Triage`. Add the other actions once the labels look right; an action no tag lists
yet can stay in the file.

### `[llm]`

| Key | Required | Meaning |
|---|---|---|
| `provider` | yes | `anthropic` (key in the `ANTHROPIC_API_KEY` secret) or `openai` (`OPENAI_API_KEY`) |
| `model` | yes | The model ID, e.g. `gpt-6-luna` or `claude-haiku-5-5` |
| `effort` | no | Anthropic: `low`, `medium`, `high`, `xhigh`, `max`. OpenAI: also `none`, `minimal`. A model may take only some of them: `gpt-6-luna` rejects `minimal`, and its mail would all get the default tag. Left out, the model's default applies; OpenAI then gets no reasoning settings, which models without reasoning need |
| `prompt` | no | Your own instructions to the model, placed after the tag list as written: which tag takes mail that fits none, which senders always matter. A `"""` string can span lines |
| `max_body_chars` | no | How much of the body the model sees, default 20000. The plain text comes first and the HTML markup gets what is left of the limit. A cut part is marked as cut |

The prompt also holds each header field value to one line of 512 UTF-16 units (separately for a
sender's display name and address) and lists up to 16 attachments, and up to 16 mailboxes each from
`To` and `Cc`, with a count of any left out. A file name, an attachment's type, the value of a bulk-mail
header field, and each display name and address in `To` and `Cc` are cut to 128 units each.

- Anthropic requests turn on server-side fallbacks (`fallbacks: "default"`): a request a model declines
  for safety reasons is retried on another model. A model without a fallback just runs alone.
- OpenAI requests set `store: false`.
- Anthropic has 60 seconds in total, including any retry delay. OpenAI has 60 seconds per attempt and retries a timed-out attempt once.

### `[actions.<name>]`

An action is named once and used by any number of tags. Names match `^[a-z][a-z0-9_-]{0,31}$`.

`type = "forward"` sends the original message on, unchanged apart from the headers above.

| Key | Required | Meaning |
|---|---|---|
| `to` | yes | One address, [verified](https://developers.cloudflare.com/email-service/configuration/destination-addresses/) in Email Routing |

`type = "webhook"` posts JSON.

| Key | Required | Meaning |
|---|---|---|
| `url` | yes | An https URL without a username or password; credentials go in `headers`. May use `${VAR}`; what a variable fills in is checked when the webhook runs |
| `headers` | no | A table of header values, which may use `${VAR}` |
| `body` | yes | A table posted as JSON. Its strings may use placeholders |

- `${VAR}` is replaced with the Worker variable or secret `VAR`, a string or a number, when the
  webhook runs. It is allowed only in `url` and `headers`, so secrets stay out of bodies.
- Placeholders are allowed only in `body`, so message text stays out of URLs and headers. They are
  `{tag}`, `{from}` (the From address), `{sender_domain}`, `{subject}`, `{to}` (the address the
  message was delivered to, the envelope recipient) and the params of the tag. The header values are held to one line of
  512 UTF-16 units, as in the prompt. They are filled inside JSON strings, so message text cannot change the
  body's structure.
- A webhook in `error_actions` gets `{error}` (`forward_failed`, `action_failed` or `unforwardable`)
  and `{detail}` (Cloudflare's reason for a failed forward, as in the log; empty for the other errors)
  with `{from}`, `{sender_domain}`, `{subject}` and `{to}`. It has no `{tag}` or params, since the
  message may never have been classified.
- A webhook whose body needs a param the model left empty is skipped.
- Redirects count as failures. Each webhook has 10 seconds.

### `[[tags]]`

| Key | Required | Meaning |
|---|---|---|
| `tag` | yes | The name the model answers with and `X-Triage` shows; matches `^[a-z][a-z0-9_-]{0,31}$` |
| `description` | yes | What belongs here. It is all the model knows about the tag |
| `params` | no | Fields to extract: each name, matching `^[a-z][a-z0-9_]{0,31}$`, with a description of what to return and in which format. A value is kept as one line of up to 2000 characters. Built-in placeholder names are reserved |
| `actions` | yes | Action names; `[]` is allowed. Forwards run first, in this order; then the webhooks run together. Without a forward the message is dropped |

### `[[rules]]`

Optional. A rule tags a message from its sender, recipient and subject, before the model is asked and
without reading the body:

```toml
[[rules]]
name = "ci"
from = "notifications@github.com"
subject = "*run failed*"
tag = "noise"
```

| Key | Required | Meaning |
|---|---|---|
| `name` | yes | Shown in `X-Triage` and logged as `rule`; matches `^[a-z][a-z0-9_-]{0,31}$` |
| `from` | one of the three | A pattern for the address in the `From` header field, without its display name: `notifications@github.com`, `*@example.com` |
| `to` | one of the three | A pattern for the address the message was delivered to, as in `{to}`: `shop+*@example.com`. Not the `To` header field: mail another mailbox forwards on arrives at the forward's target |
| `subject` | one of the three | A pattern for the subject, decoded and read as one line: `*invoice*` |
| `tag` | yes | The tag a matching message gets |

- Rules are tried in the order written, and the first that matches wins. A rule with more than one
  of the three needs them all to match.
- A pattern must fit the whole value, and `*` stands for any text, none included. Case is ignored.
  There are no other wildcards: `*@example.com` does not match `news@mail.example.com`, which
  `*@*.example.com` does.
- A rule fills the built-in placeholders but extracts nothing, so its tag cannot run a webhook that
  needs a param.
- The model is still offered every tag, a rule's included. A tag meant for rules alone can say so in
  its `description`.
- The `From` field is whatever the sender wrote, and the SPF, DKIM and DMARC results are not checked.
  Anyone can send mail that matches a rule, so a rule suits a tag that does little harm when the
  sender is forged: one that drops or sets aside, not one that lets mail past the model into a place
  you trust.

### Checked at startup

- Unknown keys anywhere are errors, so a typo fails the deploy instead of being ignored.
- A `${` that does not begin a `${VAR}`, or a near miss of a placeholder such as `{Code}`, is an error
  instead of being sent as written.
- Anthropic accepts up to 16 distinct param names across all tags. Reusing a name counts once.
- A webhook may use only placeholders that every tag running it can fill.
- A rule must name a tag that exists, and one whose webhooks need no params.

## Failure

- A forward that fails (an unverified destination, say) fails the invocation. Cloudflare then answers
  the sending server with a temporary error, and it retries later. A retry starts over, so the
  destinations that did succeed get the message again.
- A message Cloudflare marks as unforwardable is rejected before any rule is tried, without being read
  or sent to the model. Its forward would fail on every retry, so the sending server gets a permanent
  error and can tell the sender at once.
- `error_actions` run in both cases: once for a rejected message, and again on each retry of a
  failed forward. They cannot run when the Worker itself is stopped, as below.
- A Worker stopped for exceeding its CPU limit fails like a failed forward, and nothing is forwarded. The same
  message costs the same CPU on every retry, so the retries fail until the sender gives up and bounces
  it. A fixed deployment lets the pending retries through.
- A failed webhook is logged and does not fail the invocation, since a retry would forward the message
  again.
- The model is asked once per delivery attempt; there is no cache or deduplication.

## Logs

One line per message, with metadata only: subjects, bodies and the model's reasons are not logged.

```json
{"message":"otp by llm","tag":"otp","by":"llm","model":"gpt-6-luna","triage_id":"0193c8a1-7b2e-7c4d-9a5f-3e6b1d2c4f80","sender_domain":"github.com","forwarded":["me@example.com"],"webhooks":[{"name":"sms","status":"sent"}],"ms":2140}
```

| Field | Value |
|---|---|
| `message` | Summary for log viewers |
| `tag`, `by` | As in `X-Triage`. Absent for an unforwardable message |
| `rule` | The rule that matched, when one decided |
| `model` | The configured model, when it decided |
| `triage_id` | As in `X-Triage-Id`. Absent for an unforwardable message |
| `sender_domain` | The domain of the From address |
| `forwarded` | The destinations the message was forwarded to; empty when its tag has no forward |
| `failed_to` | The destination whose forward failed, after any successes listed in `forwarded` |
| `webhooks` | `sent`, `skipped` or `failed` per webhook, with the reason when not sent. On an error line these are the `error_actions` |
| `fallback` | Why the model did not decide: `provider_error`, `invalid_verdict`, `triage_error` or `message_too_large`, as in `X-Triage-Reason` |
| `provider_status` | The HTTP status code when the model provider reports one on failure |
| `error` | The message was not delivered: `forward_failed`, `action_failed` for another action exception, or `unforwardable` for a message Cloudflare will not forward |
| `detail` | Cloudflare's reason for a failed forward, as one line of up to 200 characters |
| `ms` | Time taken |

The level is error when a forward failed or the message is unforwardable, warning on a fallback or a webhook
that was not sent, and info otherwise. `observability` is on in `wrangler.jsonc`, so Cloudflare keeps these in
[Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/).

## Deploy

1. Turn on [Email Routing](https://developers.cloudflare.com/email-service/) for the domain and verify
   each forward destination.
2. Write `email-triage.toml`.
3. Deploy and set the secrets: the provider's API key, and every `${VAR}` the config uses.

   ```bash
   npm ci
   npx wrangler deploy
   npx wrangler secret put OPENAI_API_KEY
   npx wrangler secret put NOTIFY_TOKEN
   ```

4. Send the domain's mail to the Worker: in Email Routing, set an address or the catch-all to
   *Send to a Worker* → `email-triage`.

- CPU time goes mostly to parsing; waiting for the model is not CPU time. Measured on a prototype in
  December 2026: 15–30 ms for a small message and about 115 ms at 3 MB. A message over 20 MiB is
  not parsed. A message took 6–14 s in all.
- Workers Free documents 10 ms of CPU time per invocation. In the same test, invocations ran to
  1.5 s and were stopped at about 2 s. That is observed, not documented, so Workers Paid is the safer
  plan.
- `wrangler.jsonc` holds nothing deployment-specific; `email-triage.toml` is not committed.
- The message text goes to the configured provider, under that provider's API data terms.

## Development

Requires Node 24 or later.

```bash
npm ci
npm test            # vitest in workerd, the runtime the Worker deploys to
npm run typecheck   # wrangler types, then tsc over src and test
npm run build       # wrangler deploy --dry-run; needs an email-triage.toml (copy the example)
```

- The tests run the real SDKs against a fake `fetch`, and check the example config, plus
  `email-triage.toml` when one is present, so a deployment can validate its own config before uploading.
- `worker-configuration.d.ts` is generated by `wrangler types` and not committed.

### Tests against a real model

`npm run test:live` sends a dozen invented messages through the Worker's own handling, with the
example config's tags, and asks a real model for each. It checks that the provider takes the request
and that each message gets its tag and its one-time code. Forwards and webhooks are not sent.

```bash
OPENAI_API_KEY=... npm run test:live
LIVE_PROVIDER=anthropic LIVE_MODEL=claude-opus-5-5 LIVE_EFFORT=medium ANTHROPIC_API_KEY=... npm run test:live
```

| Variable | Default |
|---|---|
| `LIVE_PROVIDER` | `openai`, or `anthropic` when only its key is set |
| `LIVE_MODEL` | `gpt-5.4-mini` for OpenAI, `claude-haiku-5-5` for Anthropic |
| `LIVE_EFFORT` | `low`. Not checked against the provider's list, so a run shows whether a model takes a value |

- The key can also be in `.dev.vars`. Without one the tests are skipped.
- Each run is 13 short requests, well under a cent on the default models. `gpt-5.4-mini` is among
  the models OpenAI gives free daily tokens for, to an organization that shares its traffic with OpenAI.
- A model can answer differently from run to run, so one failed message is a reason to look, not
  proof of a bug.
- The `Live` workflow runs them on a push to `main`, weekly, and by hand with a provider, model and
  effort of your choice. It needs `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` among the repository's
  Actions secrets; a run started by hand needs the key of the provider it names. Without the secret,
  only a run started by hand fails. It does not run for pull requests.

## Security

See [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
